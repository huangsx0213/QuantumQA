/**
 * §8 疑问生命周期状态机。
 *
 * 状态：open → deferred / answered / rejected / expired / auto_closed
 * - 仅审核者动作迁移（state 中由 emit/质量环节写入后，由本模块确定性重判）。
 * - 禁止 answered/rejected → deferred；agent 不得将任意状态置为 resolved 类。
 * - expired/auto_closed 之后该 id 永不再触发暂停（除非是全新 id）。
 * - contentHash 实质变化 → 状态回 open 重新审核（reopenCount ≤ 10；仅措辞微调不重开）。
 * - questionId + contentHash + resumeId 幂等；同内容重放无副作用。
 */

export type QuestionStatus =
  | 'open'
  | 'deferred'
  | 'answered'
  | 'rejected'
  | 'expired'
  | 'auto_closed';

export type QuestionAskedBy = 'user' | 'quality' | 'analyst' | 'designer';

export interface QuestionLedgerEntry {
  questionId: string;
  contentHash: string;
  status: QuestionStatus;
  askedBy: QuestionAskedBy;
  askedAt: number;
  updatedAt: number;
  reopenCount: number;
  resumeId: string;
  relatedRequirementId?: string;
  relatedCaseId?: string;
}

export const MAX_REOPEN_COUNT = 10;

export function mergeQuestionLedgers(
  current: QuestionLedgerEntry[],
  update: QuestionLedgerEntry[],
): QuestionLedgerEntry[] {
  const byIdentity = new Map<string, QuestionLedgerEntry>();
  for (const entry of [...current, ...update]) {
    byIdentity.set(`${entry.questionId}\u0000${entry.resumeId}`, entry);
  }
  return [...byIdentity.values()];
}

/** 审核者可执行的状态迁移（仅此集合允许）。 */
const REVIEWER_TRANSITIONS: Record<QuestionStatus, QuestionStatus[]> = {
  open: ['deferred', 'answered', 'rejected'],
  deferred: ['answered', 'rejected'],
  answered: [],
  rejected: [],
  expired: [],
  auto_closed: [],
};

/** 辅助：判断两条疑问是否为同一幂等键（questionId + contentHash + resumeId）。 */
function sameIdentity(a: QuestionLedgerEntry, b: QuestionLedgerEntry): boolean {
  return a.questionId === b.questionId && a.contentHash === b.contentHash && a.resumeId === b.resumeId;
}

/**
 * 将新疑问写入账本（幂等）。若已存在同 questionId + contentHash + resumeId：
 * - status 相同且 contentHash 相同 → 无副作用，返回现有条目。
 * - contentHash 变化（实质变化）→ 状态回 open，reopenCount + 1（≤ MAX_REOPEN_COUNT）。
 *   若 reopenCount 已达上限，保持原状态不重开。
 * 若不存在 → 新增 open。
 */
export function upsertQuestion(
  ledger: QuestionLedgerEntry[],
  entry: Omit<QuestionLedgerEntry, 'askedAt' | 'updatedAt' | 'reopenCount'> & {
    askedAt?: number;
    updatedAt?: number;
    reopenCount?: number;
  },
): QuestionLedgerEntry[] {
  const now = Date.now();
  const existingIndex = ledger.findIndex(
    (e) =>
      e.questionId === entry.questionId && e.resumeId === entry.resumeId,
  );

  const nowTs = entry.askedAt ?? now;

  if (existingIndex === -1) {
    return [
      ...ledger,
      {
        ...entry,
        status: 'open',
        askedAt: nowTs,
        updatedAt: nowTs,
        reopenCount: 0,
      },
    ];
  }

  const existing = ledger[existingIndex];

  // 同内容重放（questionId + contentHash + resumeId 相同） → 幂等，无副作用。
  if (existing.contentHash === entry.contentHash) {
    return ledger;
  }

  // contentHash 实质变化 → 重开为 open，reopenCount + 1。
  if (existing.reopenCount >= MAX_REOPEN_COUNT) {
    // 达上限：不再重开，保持现有状态，仅刷新 updatedAt。
    return ledger.map((e, i) =>
      i === existingIndex ? { ...e, updatedAt: nowTs } : e,
    );
  }

  return ledger.map((e, i) =>
    i === existingIndex
      ? {
          ...e,
          contentHash: entry.contentHash,
          status: 'open',
          updatedAt: nowTs,
          reopenCount: existing.reopenCount + 1,
        }
      : e,
  );
}

/**
 * 审核者执行状态迁移。仅允许 REVIEWER_TRANSITIONS 定义的边。
 * - 禁止 answered/rejected → deferred。
 * - 禁止将任何状态置为 'resolved' 类（本模块不支持 resolved，拒绝）。
 * - expired/auto_closed 不可被审核者重新迁移（返回原账本）。
 */
export function transitionQuestion(
  ledger: QuestionLedgerEntry[],
  questionId: string,
  resumeId: string,
  nextStatus: QuestionStatus,
): QuestionLedgerEntry[] {
  const index = ledger.findIndex(
    (e) => e.questionId === questionId && e.resumeId === resumeId,
  );
  if (index === -1) return ledger;

  const entry = ledger[index];
  const allowed = REVIEWER_TRANSITIONS[entry.status];
  if (!allowed.includes(nextStatus)) return ledger;

  // expired / auto_closed 之后该 id 永不再触发暂停：不允许审核者将其迁回 open。
  if ((entry.status === 'expired' || entry.status === 'auto_closed') && nextStatus === 'open') {
    return ledger;
  }

  return ledger.map((e, i) =>
    i === index ? { ...e, status: nextStatus, updatedAt: Date.now() } : e,
  );
}

/**
 * 根据 contentHash 实质变化重判：若传入的疑问与账本中同 questionId + resumeId 的条目
 * contentHash 不同，且 reopenCount < MAX_REOPEN_COUNT，则状态回 open。
 * 仅措辞微调（contentHash 相同）不重开。
 */
export function rejudgeContentHashChange(
  ledger: QuestionLedgerEntry[],
  questionId: string,
  resumeId: string,
  newContentHash: string,
): QuestionLedgerEntry[] {
  const index = ledger.findIndex(
    (e) => e.questionId === questionId && e.resumeId === resumeId,
  );
  if (index === -1) return ledger;

  const entry = ledger[index];
  if (entry.contentHash === newContentHash) return ledger; // 仅措辞微调，不重开

  if (entry.reopenCount >= MAX_REOPEN_COUNT) return ledger; // 达上限，不重开

  return ledger.map((e, i) =>
    i === index
      ? {
          ...e,
          contentHash: newContentHash,
          status: 'open',
          updatedAt: Date.now(),
          reopenCount: e.reopenCount + 1,
        }
      : e,
  );
}

/** 根据条件筛选账本条目。 */
export function filterQuestions(
  ledger: QuestionLedgerEntry[],
  predicate: (e: QuestionLedgerEntry) => boolean,
): QuestionLedgerEntry[] {
  return ledger.filter(predicate);
}

/** 获取所有未解决（open / deferred）疑问，用于用例与导出标记。 */
export function getUnresolvedQuestions(
  ledger: QuestionLedgerEntry[],
): QuestionLedgerEntry[] {
  return ledger.filter((e) => e.status === 'open' || e.status === 'deferred');
}

/** 获取某个 requirementId 下的所有疑问。 */
export function getQuestionsByRequirement(
  ledger: QuestionLedgerEntry[],
  requirementId: string,
): QuestionLedgerEntry[] {
  return ledger.filter((e) => e.relatedRequirementId === requirementId);
}

/** 是否存在未解决疑问（用于导出/展示是否需要标记）。 */
export function hasUnresolved(ledger: QuestionLedgerEntry[]): boolean {
  return ledger.some((e) => e.status === 'open' || e.status === 'deferred');
}
