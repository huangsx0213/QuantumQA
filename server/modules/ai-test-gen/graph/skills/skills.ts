import { readFileSync, readdirSync } from 'node:fs';
import { join, basename, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import type { SkillDefinition } from '../nodes/types.ts';
import type { BatchRequirement } from '../state.ts';
import {
  makeRequirementDetailQuery,
  makeRequirementGraphQuery,
  makeFlowDetailQuery,
  makeCrossEpicImpactQuery,
  makePreviousBatchConditionsQuery,
  makePreviousBatchCasesQuery,
  type RequirementSkillRepository,
} from './data-skills.ts';
import { emitCaseSkill } from './emit-case-skill.ts';
import { emitReviewSkill, emitCoverageRowSkill } from './emit-review-skill.ts';
import { emitConditionSkill, emitAnalysisSkill } from './emit-condition-skill.ts';
import { Log } from '../../../../shared/services/logger.ts';
import {
  makeHtmlKnowledgeQuery,
  type ResolvedHtmlKnowledgeRuntime,
} from './html-knowledge.ts';
import { requirementsFromHtmlSnapshot } from '../../html-knowledge/requirement-snapshot.ts';

const __dirname = import.meta.dirname ?? dirname(fileURLToPath(import.meta.url));

// ============================================================
// ISTQB complete-read constants (design §4, t1)
// ============================================================
// 单次传输预算：>12000 走分段/未送达，不被 6000 截半。
export const MAX_GUIDE_PAYLOAD_CHARS = 12000;
// 分段大小：每篇指南正文按此大小切段，逐段送达。
export const GUIDE_SEGMENT_CHARS = 6000;
// 单次最多返回 3 本指南。
export const MAX_GUIDES_PER_CALL = 3;

// ============================================================
// Knowledge Skill Factory
// ============================================================

/**
 * Parse YAML frontmatter from a markdown file.
 * Returns the frontmatter fields and the body (content after the closing `---`).
 * If no frontmatter is present, returns an empty object and the original content.
 */
function parseFrontmatter(content: string): { frontmatter: Record<string, string>; body: string } {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
  if (!match) return { frontmatter: {}, body: content };
  const [, rawFm, body] = match;
  const frontmatter: Record<string, string> = {};
  for (const line of rawFm.split(/\r?\n/)) {
    const idx = line.indexOf(':');
    if (idx === -1) continue;
    const key = line.slice(0, idx).trim();
    const value = line.slice(idx + 1).trim();
    frontmatter[key] = value;
  }
  return { frontmatter, body };
}

/**
 * Create a Knowledge Skill from a Markdown file following Anthropic's
 * standard SKILL.md format. The file name becomes the skill name
 * (stripped of .md suffix, hyphens → underscores). The description is
 * read from the YAML frontmatter; if absent, a generic one is generated
 * from the file name. The frontmatter is stripped from the body before
 * returning the content to the LLM.
 */
function createKnowledgeSkill(mdFilePath: string): SkillDefinition {
  const fileName = basename(mdFilePath, '.md');
  const skillName = fileName.replace(/-/g, '_');

  // Read once at registration time: extract frontmatter for description,
  // cache the body (without frontmatter) for runtime invocation.
  const rawContent = readFileSync(mdFilePath, 'utf-8');
  const { frontmatter, body } = parseFrontmatter(rawContent);

  // Use frontmatter description if available; otherwise generate from filename
  const description = frontmatter.description ?? (() => {
    const label = fileName
      .replace(/^istqb_/, '')
      .replace(/_/g, ' ')
      .replace(/\b\w/g, (c) => c.toUpperCase());
    return `Load the "${label}" knowledge guide. Use when you need detailed methodology, steps, examples, or common mistakes for this technique or domain topic.`;
  })();

  // 每 run 单次加载缓存：知识文件是静态内容，且 prompt 强制 LLM 调用（MANDATORY）。
  // 实测 LLM 在同一次 ReAct 中会重复调用（designer_rules 曾加载 2 次 = 45k chars，
  // 白白进上下文）。第二次起返回简短 ack，引用首次加载的内容即可。
  let loadedOnce = false;

  return {
    name: skillName,
    description,
    schema: z.object({
      context: z
        .string()
        .optional()
        .describe('Brief context of what you are testing, to get tailored guidance'),
    }),
    func: async ({ context }) => {
      if (loadedOnce) {
        Log.for(`skill:${skillName}`).info(`already loaded this run — ack (saved ${body.length} chars)`);
        return `(${skillName} already loaded above — the full rules are in your context. Do not reload; continue.)`;
      }
      loadedOnce = true;
      Log.for(`skill:${skillName}`).info(`Loaded (${body.length} chars)${context ? `, context: ${String(context).slice(0, 60)}` : ''}`);
      return context ? `${body}\n\n---\nApplying to your context: ${context}` : body;
    },
  };
}

/**
 * Scan the knowledge directory and auto-register all .md files as Knowledge Skills.
 * Excludes individual ISTQB technique guides (already merged into the unified istqb_guide).
 *
 * 返回工厂（而非共享实例）：knowledge skill 内含"每 run 单次加载"缓存闭包。
 * 若在模块级共享实例，缓存会跨 run 泄漏（run A 加载过 → run B 误以为已加载，
 * 而 run B 上下文中其实没有内容）。每次 build*Skills 调用 create() 得到新实例。
 */
function loadKnowledgeSkills(): Array<{ name: string; create: () => SkillDefinition }> {
  const knowledgeDir = join(__dirname, 'knowledge');
  try {
    const files = readdirSync(knowledgeDir).filter((f) => f.endsWith('.md') && !f.startsWith('istqb-'));
    return files.map((f) => {
      const path = join(knowledgeDir, f);
      const name = createKnowledgeSkill(path).name;
      return { name, create: () => createKnowledgeSkill(path) };
    });
  } catch (err: any) {
    Log.for('skills').warn(`Knowledge directory not found or empty (${knowledgeDir}): ${err.message}`);
    return [];
  }
}

/**
 * Combined ISTQB technique guides: loads all ISTQB technique documents in one call.
 */
const ISTQB_GUIDE_FILES = [
  'istqb-equivalence-partitioning.md',
  'istqb-boundary-value-analysis.md',
  'istqb-decision-table.md',
  'istqb-state-transition.md',
  'istqb-use-case-testing.md',
  'istqb-integration-testing.md',
];

function normalizeTechniqueLabel(value: string): string {
  return value
    .toLowerCase()
    .replace(/^istqb[\s_-]*/, '')
    .replace(/\bguide\b/g, '')
    .replace(/\btechnique\b/g, '')
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function buildTechniqueAliases(value: string): string[] {
  const normalized = normalizeTechniqueLabel(value);
  const aliases = new Set<string>([normalized]);
  if (normalized.endsWith(' testing')) {
    aliases.add(normalized.slice(0, -' testing'.length).trim());
  }
  return Array.from(aliases);
}

// Cache ISTQB guide file contents at registration time — files are static,
// avoids repeated readFileSync on every LLM skill invocation.
const _istqbKnowledgeDir = join(__dirname, 'knowledge');
const _istqbOverviewBody = parseFrontmatter(readFileSync(join(_istqbKnowledgeDir, 'istqb-overview.md'), 'utf-8')).body;
const _istqbGuideBodies: Record<string, string> = {};
for (const f of ISTQB_GUIDE_FILES) {
  _istqbGuideBodies[f] = parseFrontmatter(readFileSync(join(_istqbKnowledgeDir, f), 'utf-8')).body;
}

// 每 run 已加载的 istqb_guide 请求集（按 techniques 规范化键），避免 LLM 重复
// 请求同一批指南时全量重发（实测单 run 重复加载，Analyst 一次拉全 6 本 33k chars）。
// 注意：缓存放工厂函数闭包内，每次 buildSkills 新建实例 —— 避免跨 run 泄漏
//（run A 加载过 ≠ run B 上下文里已有内容）。
/**
 * 把纯文本按固定大小切分为段（不拆分单行，保持段落边界尽可能完整）。
 * 每段长度 ≤ segmentChars；最后一段可能更短。
 */
function segmentText(text: string, segmentChars: number): string[] {
  const segments: string[] = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(start + segmentChars, text.length);
    // 尽量在换行处切分，避免截断一行文字
    if (end < text.length) {
      const nl = text.lastIndexOf('\n', end);
      if (nl > start && nl >= start + Math.floor(segmentChars / 2)) {
        end = nl + 1;
      }
    }
    segments.push(text.slice(start, end));
    start = end;
  }
  return segments;
}

function guideFileLabel(file: string): string {
  return file.replace(/^istqb-/, '').replace(/\.md$/, '').replace(/-/g, ' ');
}

function createIstqbGuideSkill(): SkillDefinition {
  // 每 run 已加载的 istqb_guide 请求集（按 techniques 规范化键），用于对“全部已送达”
  // 的请求集返回 ack，避免重复全量发送。
  const loadedGuideSets = new Set<string>();
  // 每 run 已送达的 (guideFile → 段索引 Set)，用于分段完整读取：未送达的段在
  // 下次调用时继续发送，直到全部送达。
  const deliveredSegments = new Map<string, Set<number>>();

  return {
  name: 'istqb_guide',
  description: 'Load ISTQB technique guide(s). Pass an explicit techniques array with up to 3 techniques or test levels per call. Omit techniques for the compact overview only. Call again for additional guides. Use when you need methodology, steps, examples, or common mistakes for a test design technique or test level.',
  schema: z.object({
    techniques: z
      .array(z.string())
      .optional()
      .describe('Specific techniques or test levels to focus on (omit to load the compact overview only)'),
    context: z
      .string()
      .optional()
      .describe('Brief context of what you are testing'),
  }),
  func: async ({ techniques, context }) => {
    const requestedTechniqueAliases = Array.isArray(techniques)
      ? techniques.flatMap((technique) => buildTechniqueAliases(String(technique)))
      : [];

    // P1: 无 techniques 时只返回紧凑概览（不参与分段/分批逻辑，单次完送）。
    if (!Array.isArray(techniques) || techniques.length === 0) {
      const cacheKey = '__overview__';
      if (loadedGuideSets.has(cacheKey)) {
        const ack = '(ISTQB overview already loaded above — refer to it; do not reload.)';
        Log.for('skill:istqb_guide').info('already loaded "__overview__" this run — ack');
        return ack;
      }
      loadedGuideSets.add(cacheKey);
      const overview = _istqbOverviewBody;
      Log.for('skill:istqb_guide').info(`Loaded overview only (${overview.length} chars) — call again with techniques for detailed guides`);
      return context
        ? `${overview}\n\n---\nApplying to your context: ${context}`
        : overview;
    }

    const cacheKey = requestedTechniqueAliases.length > 0
      ? [...requestedTechniqueAliases].sort().join('|')
      : '__overview__';

    const selectedFiles = ISTQB_GUIDE_FILES.filter((f) => {
      const fileTechniqueName = f.replace(/^istqb-/, '').replace(/\.md$/, '').replace(/-/g, ' ');
      const fileAliases = buildTechniqueAliases(fileTechniqueName);
      return requestedTechniqueAliases.some((requested) => fileAliases.includes(requested));
    });

    if (selectedFiles.length === 0) {
      const ack = '(No matching ISTQB guides found for the requested techniques.)';
      Log.for('skill:istqb_guide').warn(`no matching guides for aliases ${requestedTechniqueAliases.join(', ')}`);
      return ack;
    }

    // 单次最多返回 3 本指南（§4 t1：MAX_GUIDES_PER_CALL=3）。
    const served = selectedFiles.slice(0, MAX_GUIDES_PER_CALL);
    const dropped = selectedFiles.slice(MAX_GUIDES_PER_CALL);

    // 计算所有待送达段（未送达优先），按文件顺序排列。
    const pending: Array<{ file: string; index: number; text: string }> = [];
    for (const f of served) {
      const allSegments = segmentText(_istqbGuideBodies[f], GUIDE_SEGMENT_CHARS);
      const delivered = deliveredSegments.get(f) ?? new Set<number>();
      for (let i = 0; i < allSegments.length; i++) {
        if (!delivered.has(i)) {
          pending.push({ file: f, index: i, text: allSegments[i] });
        }
      }
    }

    // 全部已送达 → ack（与 loadedGuideSets 兼容：重复请求同一技术集不重发）。
    if (pending.length === 0) {
      loadedGuideSets.add(cacheKey);
      const ack = requestedTechniqueAliases.length > 0
        ? '(ISTQB guides for these techniques already loaded above — refer to them; do not reload.)'
        : '(ISTQB overview already loaded above — refer to it; do not reload.)';
      Log.for('skill:istqb_guide').info(`already loaded "${cacheKey}" this run — ack`);
      return ack;
    }

    // 按单次传输预算 MAX_GUIDE_PAYLOAD_CHARS 截断送达，不被 GUIDE_SEGMENT_CHARS 截半。
    let deliveredChars = 0;
    const toDeliver: Array<{ file: string; index: number; text: string }> = [];
    for (const seg of pending) {
      if (deliveredChars + seg.text.length > MAX_GUIDE_PAYLOAD_CHARS && toDeliver.length > 0) {
        break;
      }
      toDeliver.push(seg);
      deliveredChars += seg.text.length;
      let d = deliveredSegments.get(seg.file);
      if (!d) { d = new Set<number>(); deliveredSegments.set(seg.file, d); }
      d.add(seg.index);
    }

    const stillUndelivered = pending.slice(toDeliver.length);

    const parts = toDeliver.map((s) => s.text);
    const combined = parts.join('\n\n---\n\n');

    let note = '';
    if (dropped.length > 0) {
      note += `\n\n(Loaded ${served.length}/${selectedFiles.length} requested guides — this call caps at ${MAX_GUIDES_PER_CALL} guides. If you still need ${dropped.map(guideFileLabel).join(', ')}, call istqb_guide again with just that technique.)`;
    }
    if (stillUndelivered.length > 0) {
      const remaining = stillUndelivered.map((s) => `${guideFileLabel(s.file)} §${s.index + 1}`).join(', ');
      note += `\n\n【未送达清单】：以上内容已按 ${GUIDE_SEGMENT_CHARS} 字/段分段，单次预算 ${MAX_GUIDE_PAYLOAD_CHARS} 字已用完，尚未送达的片段：${remaining}。请再次调用 istqb_guide 读取剩余片段；未完整读取的指南不会自动重复，按需继续调用。只提精简建议，不自动修改指导内容。`;
    } else {
      loadedGuideSets.add(cacheKey);
      note += '\n\n（该批指南已全部送达完毕。）';
    }

    Log.for('skill:istqb_guide').info(
      `Delivered ${toDeliver.length}/${pending.length} pending segments (${deliveredChars} chars)` +
      `${stillUndelivered.length > 0 ? `, ${stillUndelivered.length} undelivered` : ''}` +
      `${dropped.length > 0 ? `, ${dropped.length} guides deferred` : ''}`,
    );
    return context
      ? `${combined}${note}\n\n---\nApplying to your context: ${context}`
      : `${combined}${note}`;
  },
  };
}

// ============================================================
// Skill Groups
// ============================================================

// Registry of knowledge .md files — lazily scanned at import time.
// File CONTENTS are read on-demand when the skill function is invoked.
const knowledgeSkills = loadKnowledgeSkills();

/**
 * Skills bound to the Analyst: Data + ISTQB Guide + Knowledge Base.
 * Requires runId for historical logs and projectId for tenant-scoped data lookups.
 * Passes batchRequirements for requirement_detail_query fallback.
 */
export function buildAnalystSkills(
  runId: string,
  projectId: string,
  batchRequirements?: BatchRequirement[],
  htmlKnowledge?: ResolvedHtmlKnowledgeRuntime,
): SkillDefinition[] {
  const requirementRepository = snapshotRequirementRepository(htmlKnowledge);
  const cacheScope = requirementCacheScope(runId, projectId, htmlKnowledge);
  const skills: SkillDefinition[] = [
    makeRequirementDetailQuery(projectId, batchRequirements, requirementRepository, cacheScope),
    makeRequirementGraphQuery(projectId, requirementRepository),
    makeFlowDetailQuery(projectId, requirementRepository, cacheScope),
    makeCrossEpicImpactQuery(projectId, requirementRepository),
    makePreviousBatchConditionsQuery(runId, projectId, undefined, requirementRepository),
    createIstqbGuideSkill(),
    ...knowledgeSkills.filter((s) => s.name === 'analyst_rules').map((s) => s.create()),
    // Tool Use 强制结构化：Analyst 分片声明条件（emit_analysis once + 每 condition 一次 emit_condition）。
    emitAnalysisSkill,
    emitConditionSkill,
  ];
  if (htmlKnowledge) {
    skills.push(makeHtmlKnowledgeQuery({
      runId,
      currentBatch: batchRequirements ?? [],
      runtime: htmlKnowledge,
    }));
  }
  return skills;
}

/**
 * Skills bound to the Designer: Data (subset) + ISTQB Guide + Knowledge Base.
 * Requires runId for historical logs and projectId for tenant-scoped data lookups.
 * Passes batchRequirements for requirement_detail_query fallback.
 */
export function buildDesignerSkills(
  runId: string,
  projectId: string,
  batchRequirements?: BatchRequirement[],
  htmlKnowledge?: ResolvedHtmlKnowledgeRuntime,
): SkillDefinition[] {
  const requirementRepository = snapshotRequirementRepository(htmlKnowledge);
  const cacheScope = requirementCacheScope(runId, projectId, htmlKnowledge);
  const skills: SkillDefinition[] = [
    makeRequirementDetailQuery(projectId, batchRequirements, requirementRepository, cacheScope),
    makeRequirementGraphQuery(projectId, requirementRepository),
    makeFlowDetailQuery(projectId, requirementRepository, cacheScope),
    makePreviousBatchCasesQuery(runId, projectId, undefined, requirementRepository),
    createIstqbGuideSkill(),
    ...knowledgeSkills.filter((s) => s.name === 'designer_rules').map((s) => s.create()),
    // Tool Use 强制结构化：verb 在 API 层 enum 强制，data/expectation 按 verb 配对强制。
    // LLM 写 case 必须通过 emit_case，无法写出非词表 verb。
    emitCaseSkill,
  ];
  if (htmlKnowledge) {
    skills.push(makeHtmlKnowledgeQuery({
      runId,
      currentBatch: batchRequirements ?? [],
      runtime: htmlKnowledge,
    }));
  }
  return skills;
}

/**
 * Skills bound to the Quality Manager: Data + Knowledge Base.
 * Requires runId for historical logs and projectId for tenant-scoped data lookups.
 * Passes batchRequirements for requirement_detail_query fallback.
 */
export function buildQualitySkills(
  runId: string,
  projectId: string,
  batchRequirements?: BatchRequirement[],
  htmlKnowledge?: ResolvedHtmlKnowledgeRuntime,
): SkillDefinition[] {
  const requirementRepository = snapshotRequirementRepository(htmlKnowledge);
  const cacheScope = requirementCacheScope(runId, projectId, htmlKnowledge);
  const skills: SkillDefinition[] = [
    makeRequirementDetailQuery(projectId, batchRequirements, requirementRepository, cacheScope),
    makeFlowDetailQuery(projectId, requirementRepository, cacheScope),
    makePreviousBatchCasesQuery(runId, projectId, undefined, requirementRepository),
    createIstqbGuideSkill(),
    ...knowledgeSkills.filter((s) => s.name === 'quality_rules').map((s) => s.create()),
    // Tool Use 强制结构化：Quality 不再全量重写 finalTestCases，改为 emit_review
    // （每 case 评审结论 + 差异）+ emit_coverage_row（每 condition 语义评估）。
    emitReviewSkill,
    emitCoverageRowSkill,
  ];
  if (htmlKnowledge) {
    skills.push(makeHtmlKnowledgeQuery({
      runId,
      currentBatch: batchRequirements ?? [],
      runtime: htmlKnowledge,
    }));
  }
  return skills;
}

function snapshotRequirementRepository(
  htmlKnowledge: ResolvedHtmlKnowledgeRuntime | undefined,
): RequirementSkillRepository | undefined {
  if (!htmlKnowledge) return undefined;
  const requirements = requirementsFromHtmlSnapshot(htmlKnowledge.snapshot);
  return {
    listByProject: (projectId) => {
      if (projectId !== htmlKnowledge.projectId) {
        throw new Error('HTML knowledge requirement source belongs to another project');
      }
      return requirements;
    },
  };
}

function requirementCacheScope(
  runId: string,
  projectId: string,
  htmlKnowledge: ResolvedHtmlKnowledgeRuntime | undefined,
): string {
  // 缓存 key 必须包含 runId，否则 reqDetailCache / flowDetailCache 会按项目
  // 共享，跨 run（尤其是并发 run）下会串数据。无论是否有 htmlKnowledge，
  // 都把 runId 带入 key，并在 run 结束/批次结束通过 clearQueryCache() 回收。
  return `${projectId}:${runId}${htmlKnowledge ? `:${htmlKnowledge.reference.knowledgeSetId}:${htmlKnowledge.reference.requirementSnapshotHash}` : ''}`;
}

