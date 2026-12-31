import { describe, it, expect } from 'vitest';
import {
  MAX_GUIDE_PAYLOAD_CHARS,
  GUIDE_SEGMENT_CHARS,
  MAX_GUIDES_PER_CALL,
} from '../graph/skills/skills.ts';
import {
  MAX_TOOL_RESULT_CHARS,
  ISTQB_GUIDE_TOOL_MAX_CHARS,
  UNTRUNCATED_TOOLS,
} from '../graph/nodes/utils.ts';
import { MAX_BATCH_REQUIREMENT_IDS, MAX_BATCH_HISTORY_ITEMS } from '../graph/skills/data-skills.ts';

describe('ISTQB 完整读取（§4, t1）分页/分段预算常量', () => {
  it('MAX_GUIDE_PAYLOAD_CHARS=12000：单次传输预算，>12000 走分段/未送达，不被 6000 截半', () => {
    expect(MAX_GUIDE_PAYLOAD_CHARS).toBe(12000);
  });

  it('GUIDE_SEGMENT_CHARS=6000：分段大小，每篇指南正文按此大小切段逐段送达', () => {
    expect(GUIDE_SEGMENT_CHARS).toBe(6000);
  });

  it('MAX_GUIDES_PER_CALL=3：单次最多返回 3 本详细指南', () => {
    expect(MAX_GUIDES_PER_CALL).toBe(3);
  });

  it('ISTQB_GUIDE_TOOL_MAX_CHARS=24000：工具层上限，允许完整送达（不被 6000 截半）', () => {
    expect(ISTQB_GUIDE_TOOL_MAX_CHARS).toBe(24000);
  });

  it('UNTRUNCATED_TOOLS 包含 istqb_guide=24000 与 draft_case_detail_query=120000', () => {
    expect(UNTRUNCATED_TOOLS['istqb_guide']).toBe(24000);
    expect(UNTRUNCATED_TOOLS['draft_case_detail_query']).toBe(120_000);
  });

  it('MAX_TOOL_RESULT_CHARS=6000：普通工具结果截断上限（istqb_guide 被 UNTRUNCATED_TOOLS 单独豁免）', () => {
    expect(MAX_TOOL_RESULT_CHARS).toBe(6000);
  });
});
