import type { CoverageMatrixContract, FinalTestCaseContract } from './agent-contracts.ts';

export interface QualityOutput {
  finalTestCases?: FinalTestCaseContract[];
  coverageMatrix?: CoverageMatrixContract;
  qualityGaps?: boolean;
}

/** Logs arrive in creation order (with rowid breaking timestamp ties). */
export function latestQualityOutputs(logs: readonly {
  batch: number;
  status: string;
  output_data: QualityOutput | null;
}[]): QualityOutput[] {
  const latest = new Map(logs.map((log) => [log.batch, log]));
  return [...latest.values()]
    .sort((a, b) => a.batch - b.batch)
    .flatMap((log) => log.status === 'COMPLETED' && log.output_data ? [log.output_data] : []);
}

export function caseExportKey(testCase: { title: string; conditionId?: string | null }): string {
  return JSON.stringify([testCase.title, testCase.conditionId ?? '']);
}

export function summarizeQualityOutputs(outputs: readonly QualityOutput[], totalBatches = outputs.length) {
  const cases = new Map<string, FinalTestCaseContract>();
  let rejectedCount = 0;
  let missingCount = 0;
  let duplicateCount = 0;
  let batchesWithGaps = Math.max(0, totalBatches - outputs.length);

  for (const output of outputs) {
    let approvedCount = 0;
    const finalCases = Array.isArray(output.finalTestCases) ? output.finalTestCases : [];
    for (const testCase of finalCases) {
      if (testCase?.status === 'rejected') rejectedCount++;
      if (testCase?.status !== 'approved' && testCase?.status !== 'approved_with_changes') continue;
      approvedCount++;
      const key = caseExportKey(testCase);
      if (cases.has(key)) duplicateCount++;
      else cases.set(key, testCase);
    }
    const batchMissingCount = output.coverageMatrix?.summary?.missingConditions ?? 0;
    missingCount += batchMissingCount;
    if (output.qualityGaps || approvedCount === 0 || batchMissingCount > 0) batchesWithGaps++;
  }

  return {
    cases: [...cases.values()],
    stats: { totalCases: cases.size, rejectedCount, missingCount, duplicateCount, batchesWithGaps },
  };
}
