import type { CoverageMatrixContract, FinalTestCaseContract } from './agent-contracts.ts';

type LoggedFinalTestCase = Omit<FinalTestCaseContract, 'status'> & { status?: FinalTestCaseContract['status'] };

export interface QualityOutput {
  finalTestCases?: LoggedFinalTestCase[];
  coverageMatrix?: CoverageMatrixContract;
  qualityGaps?: boolean;
}

/** Take the latest completed output with final cases in each batch. Logs arrive in creation order. */
export function latestQualityOutputs(logs: readonly {
  batch: number;
  status: string;
  output_data: QualityOutput | null;
}[]): QualityOutput[] {
  const latest = new Map<number, QualityOutput>();
  for (const { batch, status, output_data } of logs) {
    if (status === 'COMPLETED' && output_data && Array.isArray(output_data.finalTestCases)) {
      latest.set(batch, output_data);
    }
  }
  return [...latest.entries()].sort(([a], [b]) => a - b).map(([, output]) => output);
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
      if (!testCase || typeof testCase !== 'object' || Array.isArray(testCase)) continue;
      // Historical logs stored final cases without a review verdict.
      const status = testCase.status === undefined ? 'approved' : testCase.status;
      if (status === 'rejected') rejectedCount++;
      if (status !== 'approved' && status !== 'approved_with_changes') continue;
      approvedCount++;
      const key = caseExportKey(testCase);
      if (cases.has(key)) duplicateCount++;
      else cases.set(key, { ...testCase, status });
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
