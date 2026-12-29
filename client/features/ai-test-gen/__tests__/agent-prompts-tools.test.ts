import { describe, expect, it } from 'vitest';
import { AGENT_TOOLS } from '../AgentPromptsPanel.tsx';

/**
 * P2-1: AgentPromptsPanel 的 AGENT_TOOLS 展示列表与服务端实际 skill/工具列表保持一致。
 * 此架构测试防止 UI 硬编码列表再次与服务端漂移（保留已删除的 istqb_* 单项指南、
 * knowledge_base；漏掉 emit_* 工具、rules 类 skill、cross_epic_impact_query、
 * previous_batch_*_query）。
 */
describe('AgentPromptsPanel AGENT_TOOLS anti-drift', () => {
  const analyst = AGENT_TOOLS.test_analyst;
  const designer = AGENT_TOOLS.test_designer;
  const quality = AGENT_TOOLS.quality_manager;

  it('should not list obsolete istqb_* single technique guides', () => {
    for (const tools of [analyst, designer, quality]) {
      expect(tools).not.toContain('istqb_equivalence_partitioning');
      expect(tools).not.toContain('istqb_boundary_value_analysis');
      expect(tools).not.toContain('istqb_decision_table');
      expect(tools).not.toContain('istqb_state_transition');
      expect(tools).not.toContain('istqb_use_case_testing');
    }
  });

  it('should not list the obsolete knowledge_base tool', () => {
    for (const tools of [analyst, designer, quality]) {
      expect(tools).not.toContain('knowledge_base');
    }
  });

  it('should list emit_* tools for the owning agent', () => {
    expect(analyst).toContain('emit_analysis');
    expect(analyst).toContain('emit_condition');
    expect(designer).toContain('emit_case');
    expect(quality).toContain('emit_review');
    expect(quality).toContain('emit_coverage_row');
  });

  it('should list rules class skills for each agent', () => {
    expect(analyst).toContain('analyst_rules');
    expect(designer).toContain('designer_rules');
    expect(quality).toContain('quality_rules');
  });

  it('should list cross-epic and previous-batch query tools', () => {
    expect(analyst).toContain('cross_epic_impact_query');
    expect(analyst).toContain('previous_batch_conditions_query');
    expect(designer).toContain('previous_batch_cases_query');
    expect(quality).toContain('previous_batch_cases_query');
  });

  it('should still list html_knowledge_query for all agents', () => {
    for (const tools of [analyst, designer, quality]) {
      expect(tools).toContain('html_knowledge_query');
    }
  });
});
