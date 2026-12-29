// @vitest-environment node
import type { QualityOutput } from '../test-gen-results.ts';
import { describe, expect, it } from 'vitest';
import { summarizeQualityOutputs } from '../test-gen-results.ts';

/**
 * P2-3: summarizeQualityOutputs 多批次缺口统计。
 *
 * 修复前：checkpoints.ts 调用 `summarizeQualityOutputs([state])`，totalBatches
 * 默认取 outputs.length（=1），多批次 run 下 batchesWithGaps 低估。
 * 修复后：传入真实批次数 totalBatches，起始 batchesWithGaps =
 * Math.max(0, totalBatches - outputs.length)，再逐输出累计。
 */
describe('summarizeQualityOutputs multi-batch', () => {
  const completedOutput: QualityOutput = {
    finalTestCases: [{ id: 'c-1', title: 'Case 1', conditionId: 'cond-1', status: 'approved' } as any],
    coverageMatrix: { summary: { missingConditions: 0 }, rows: [] } as any,
  };

  it('reports batchesWithGaps when some batches have no completed output', () => {
    // 3 批总批次，只有第 1 批有完成输出，第 2、3 批缺失 → 至少 2 个缺口批次
    const { stats } = summarizeQualityOutputs([completedOutput], 3);
    expect(stats.batchesWithGaps).toBeGreaterThanOrEqual(2);
  });

  it('reports 0 gaps when every batch has a completed output with no missing conditions', () => {
    const outputs: QualityOutput[] = [
      { ...completedOutput, finalTestCases: [{ ...completedOutput.finalTestCases![0], title: 'Case 1' }] } as any,
      { ...completedOutput, finalTestCases: [{ ...completedOutput.finalTestCases![0], title: 'Case 2' }] } as any,
    ];
    const { stats } = summarizeQualityOutputs(outputs, 2);
    expect(stats.batchesWithGaps).toBe(0);
    expect(stats.totalCases).toBe(2);
  });

  it('counts batchesWithGaps for outputs that carry qualityGaps or missing conditions', () => {
    const outputs = [
      { ...completedOutput, coverageMatrix: { summary: { missingConditions: 1 }, rows: [] } } as any,
      completedOutput,
    ];
    const { stats } = summarizeQualityOutputs(outputs, 2);
    expect(stats.batchesWithGaps).toBe(1);
    expect(stats.missingCount).toBe(1);
  });

  it('treats empty outputs array with total batches as all gaps', () => {
    const { stats } = summarizeQualityOutputs([], 3);
    expect(stats.batchesWithGaps).toBe(3);
    expect(stats.totalCases).toBe(0);
  });
});
