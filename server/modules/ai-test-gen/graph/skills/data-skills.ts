import { z } from 'zod';
import type { Requirement } from '../../../../../shared/contracts/index.ts';
import { requirementRepo } from '../../../requirements/repository.ts';
import { pipelineRepo } from '../../repository.ts';
import type { SkillDefinition } from '../nodes/types.ts';
import type { BatchRequirement } from '../state.ts';
import { Log } from '../../../../shared/services/logger.ts';
import { CoverageIndex, type IndexedComponentCondition } from '../../coverage-index.ts';

// ============================================================
// Batch limits (design §5.2a)
// ============================================================
// 单次批量查询最多处理的 requirement ID 数；超过则只取前 N 条，其余被静默舍弃
//（不新增工具、不改工具名与既有失败语义：不报错、不中断）。
export const MAX_BATCH_REQUIREMENT_IDS = 5;
// previous_batch_* 查询最多返回的历史条目数。
export const MAX_BATCH_HISTORY_ITEMS = 20;

// ============================================================
// Query cache — prevents LLM from re-querying same IDs
// ============================================================
const reqDetailCache = new Map<string, unknown>();
const flowDetailCache = new Map<string, unknown>();

export interface RequirementSkillRepository {
  listByProject(projectId: string): Requirement[];
}

export interface PreviousBatchSkillRepository {
  getRun(runId: string): { project_id: string } | undefined;
}

const OWNERSHIP_SAFE_REQUIREMENT_ERROR = 'Requirement not found in current project';
const OWNERSHIP_SAFE_FLOW_ERROR = 'Flow not found in current project';

/**
 * 启发式识别"条件 ID"形态（如 C-001），用于给 LLM 传错参数时返回 actionable 提示。
 * 项目 requirement ID 以 "req-" 为前缀，条件 ID 形如 C-001，冲突概率极低。
 */
function isConditionIdLike(id: string): boolean {
  return /^C-?\d+(?:-[\w-]+)?$/i.test(id);
}

export function clearQueryCache(): void {
  reqDetailCache.clear();
  flowDetailCache.clear();
}

/**
 * 从 run.state 的 CoverageIndex 读取覆盖记忆（摘要 + 组件条件/用例明细）。
 * 取代"每次全量扫 agent_logs"——index 由 orchestrator 逐批 addCondition/addCase
 * 增量累积并持久化。缺失/损坏时返回空 index。
 */
export function loadCoverageIndex(runId: string): CoverageIndex {
  const stateStr = pipelineRepo.getRunState(runId);
  if (!stateStr) return new CoverageIndex();
  try {
    const parsed = JSON.parse(stateStr);
    if (Array.isArray(parsed)) return CoverageIndex.fromSummaryEntries(parsed);
    return CoverageIndex.deserialize(parsed);
  } catch {
    return new CoverageIndex();
  }
}

/**
 * 读取 Analyst 在之前批次产出的组件条件明细（供 Analyst 校验 dependencies、
 * Designer 构建 availableComponentConditions），不再扫 agent_logs。
 */
export function loadComponentConditions(runId: string): IndexedComponentCondition[] {
  return loadCoverageIndex(runId).allComponentConditions();
}

// ============================================================
// requirement_detail_query (supports single or batch)
// Factory accepts optional batch context for graceful fallback
// when a requirement is not found in the DB.
// ============================================================

/**
 * Build a requirement_detail_query skill with optional fallback to batch context.
 * When a requirement ID is not found in the DB, the skill falls back to the
 * batch context (currentBatch records) to provide title/description/level.
 */
export function makeRequirementDetailQuery(
  projectId: string,
  batchRequirements?: BatchRequirement[],
  repository: RequirementSkillRepository = requirementRepo,
  cacheScope = projectId,
): SkillDefinition {
  // Build a lookup map for O(1) fallback
  const fallbackMap = new Map<string, BatchRequirement>();
  if (batchRequirements) {
    for (const req of batchRequirements) {
      fallbackMap.set(req.id, req);
    }
  }

  return {
    name: 'requirement_detail_query',
    description:
      'Query full details of one or more requirements including description, acceptance criteria (AC), child requirements, and relatedRequirementIds. Use when you need requirement evidence, whether the requirement is in the current batch or outside it. Pass a single requirementId or an array of requirementIds for batch query.',
    schema: z.object({
      requirementId: z.union([z.string(), z.array(z.string())]).describe('A single requirement ID or an array of IDs for batch query'),
    }),
    func: async (args) => {
      const rawId = args.requirementId;
      const ids: string[] = Array.isArray(rawId) ? rawId : [rawId];
      const isBatch = ids.length > 1 || Array.isArray(rawId);
      const projectRequirements = repository.listByProject(projectId);
      const requirementsById = new Map(projectRequirements.map((requirement) => [requirement.id, requirement]));

      // Dedup: separate cached vs new
      const cached: string[] = [];
      const newIds: string[] = [];
      for (const id of ids) {
        const key = scopedCacheKey(cacheScope, id);
        const isAvailable = requirementsById.has(id) || fallbackMap.has(id);
        if (isAvailable && reqDetailCache.has(key)) { cached.push(id); } else { newIds.push(id); }
      }
      const rqLog = Log.for('skill:req_detail_query');
      if (cached.length > 0) {
        rqLog.kv('cache', `hit ${cached.length}, new ${newIds.length}`);
      } else if (newIds.length > 0) {
        rqLog.info(newIds.length > 1 ? `Batch querying ${newIds.length} requirements` : `Querying requirement ${newIds[0]}`);
      }

      const queryOne = (id: string) => {
        const cacheKey = scopedCacheKey(cacheScope, id);
        const req = requirementsById.get(id);
        if (!req) {
          // Graceful fallback: use batch context if available
          const batchReq = fallbackMap.get(id);
          if (batchReq) {
            rqLog.warn(`Requirement ${id} not found in DB — using batch context fallback`);
            const result = {
              id: batchReq.id,
              title: batchReq.title,
              description: batchReq.description ?? '',
              level: batchReq.level,
              status: 'unknown',
              isFlow: batchReq.isFlow ?? false,
              flowType: null,
              relatedRequirementIds: [],
              parent: null,
              children: [],
              _warning: 'Requirement not found in DB; data derived from batch context. Some fields may be incomplete.',
            };
            reqDetailCache.set(cacheKey, result);
            return result;
          }
const result = isConditionIdLike(id)
            ? {
                error: OWNERSHIP_SAFE_REQUIREMENT_ERROR,
                _hint: `"${id}" looks like a condition ID, not a requirement ID. Pass the condition's \`requirementId\` field (e.g. "req-...") instead.`,
              }
            : { error: OWNERSHIP_SAFE_REQUIREMENT_ERROR };
          reqDetailCache.set(cacheKey, result);
          return result;
        }

        const children = projectRequirements.filter((r) => r.parentId === id);

        const parent = req.parentId ? requirementsById.get(req.parentId) : undefined;

        const result = {
          id: req.id,
          title: req.title,
          description: req.description,
          level: req.level,
          status: req.status,
          isFlow: req.isFlow ?? false,
          flowType: req.flowType ?? null,
          relatedRequirementIds: (req.relatedRequirementIds ?? [])
            .filter((relatedId) => requirementsById.has(relatedId)),
          parent: parent
            ? { id: parent.id, title: parent.title, level: parent.level }
            : null,
          children: children.map((c) => ({
            id: c.id,
            title: c.title,
            level: c.level,
            flowType: c.flowType ?? null,
            relatedRequirementIds: (c.relatedRequirementIds ?? [])
              .filter((relatedId) => requirementsById.has(relatedId)),
          })),
        };
        reqDetailCache.set(cacheKey, result);
        return result;
      };

      // §5.2a：单次批量查询最多处理 MAX_BATCH_REQUIREMENT_IDS 条，超出静默舍弃
      //（不报错、不中断，不改既有失败语义）。
      const cappedNewIds = newIds.slice(0, MAX_BATCH_REQUIREMENT_IDS);
      if (cappedNewIds.length < newIds.length) {
        rqLog.warn(`Batch query capped: ${newIds.length} requested, serving ${cappedNewIds.length} (limit ${MAX_BATCH_REQUIREMENT_IDS})`);
      }

      // Query only new IDs (capped)
      for (const id of cappedNewIds) {
        queryOne(id);
      }

      // Build merged results in original order
      const merged: Record<string, unknown> = {};
      let found = 0;
      for (const id of ids) {
        const cachedResult = reqDetailCache.get(scopedCacheKey(cacheScope, id));
        if (cachedResult && !(cachedResult as any).error) {
          merged[id] = cachedResult;
          found++;
        } else if (cachedResult) {
          merged[id] = cachedResult;
        }
      }

      if (newIds.length > 0) {
        rqLog.info(`Found ${found}/${ids.length} requirements (${cached.length} cached)`);
      }

      return isBatch ? merged : merged[ids[0]];
    },
  };
}

// ============================================================
// requirement_graph_query (expands related requirements + flows)
// ============================================================
export function makeRequirementGraphQuery(
  projectId: string,
  repository: RequirementSkillRepository = requirementRepo,
): SkillDefinition {
  return {
    name: 'requirement_graph_query',
    description:
      'Expand the requirement graph around one or more requirement IDs. Returns parent, children, siblings, relatedRequirementIds references (incoming/outgoing), and associated business flows. Use when you need to discover integration surfaces, cross-requirement dependencies, or associated flows for test planning — relatedRequirementIds and flow associations help identify component vs flow boundaries. Optionally pass flowIds to include user-selected flows in the graph result. Pass a single requirementId or an array for batch expansion.',
    schema: z.object({
      requirementId: z.union([z.string(), z.array(z.string())]).describe('A single requirement ID or an array of IDs to expand from'),
      flowId: z.union([z.string(), z.array(z.string())]).optional().describe('Optional: user-selected flow IDs to include in the graph result'),
    }),
    func: async (args) => {
      const rawId = args.requirementId;
      const seedIds: string[] = Array.isArray(rawId) ? rawId : [rawId];
      const rawFlowId = args.flowId;
      const selectedFlowIds: string[] = rawFlowId ? (Array.isArray(rawFlowId) ? rawFlowId : [rawFlowId]) : [];

      const rgqLog = Log.for('skill:req_graph_query');
      rgqLog.info(`Expanding graph from ${seedIds.length} seed(s)${selectedFlowIds.length > 0 ? `, ${selectedFlowIds.length} selected flow(s)` : ''}`);

      const allReqs = repository.listByProject(projectId);
      const requirementsById = new Map(allReqs.map((requirement) => [requirement.id, requirement]));
      const hasInvalidRequirement = seedIds.some((id) => !requirementsById.has(id));
      const hasInvalidFlow = selectedFlowIds.some((id) => {
        const flow = requirementsById.get(id);
        return !flow || !flow.isFlow || flow.status !== 'APPROVED';
      });
      if (hasInvalidRequirement || hasInvalidFlow) {
        rgqLog.warn('One or more graph IDs are unavailable in the current project');
        return { error: 'One or more requirements or flows were not found in current project' };
      }
      const allFlowStories = allReqs.filter(r => r.level === 'story' && r.isFlow && r.status === 'APPROVED');

      // === Build graph for each seed ===
      const graphEntries: Record<string, unknown> = {};
      const collectedReqIds = new Set<string>(seedIds);
      const collectedFlowIds = new Set<string>();

      for (const seedId of seedIds) {
        const req = requirementsById.get(seedId);
        if (!req) continue;

        // Parent
        const parent = req.parentId ? requirementsById.get(req.parentId) : undefined;
        if (parent) collectedReqIds.add(parent.id);

        // Children
        const children = allReqs.filter((r) => r.parentId === seedId);
        children.forEach((c) => collectedReqIds.add(c.id));

        // Siblings
        const siblings = req.parentId
          ? allReqs.filter((r) => r.parentId === req.parentId && r.id !== seedId)
          : [];
        siblings.forEach((s) => collectedReqIds.add(s.id));

        // Outgoing references: this requirement's AC children's relatedRequirementIds
        const outgoingRefs = new Set<string>();
        for (const ac of allReqs.filter(r => r.parentId === seedId && r.level === 'ac')) {
          for (const refId of ac.relatedRequirementIds ?? []) {
            if (requirementsById.has(refId)) outgoingRefs.add(refId);
          }
        }
        outgoingRefs.forEach((d) => collectedReqIds.add(d));

        // Incoming references: other ACs that reference this requirement
        const incomingRefs = new Set<string>();
        for (const other of allReqs) {
          if (other.level !== 'ac') continue;
          if ((other.relatedRequirementIds ?? []).includes(seedId)) {
            if (other.parentId && requirementsById.has(other.parentId)) incomingRefs.add(other.parentId);
          }
        }
        incomingRefs.forEach((d) => collectedReqIds.add(d));

        // Associated business flows
        const associatedFlows = allFlowStories.filter(flowStory => {
          const flowACs = allReqs.filter(r => r.parentId === flowStory.id && r.level === 'ac');
          return flowACs.some(ac => (ac.relatedRequirementIds ?? []).includes(seedId));
        });
        associatedFlows.forEach((f) => collectedFlowIds.add(f.id));

        graphEntries[seedId] = {
          seed: { id: req.id, title: req.title, level: req.level },
          parent: parent ? { id: parent.id, level: parent.level } : null,
          children: children.map((c) => ({ id: c.id, level: c.level })),
          siblings: siblings.map((s) => ({ id: s.id, level: s.level })),
          outgoingReferences: [...outgoingRefs].map((id) => {
            const r = requirementsById.get(id);
            return r ? { id: r.id, level: r.level } : null;
          }).filter(Boolean),
          incomingReferences: [...incomingRefs].map((id) => {
            const r = requirementsById.get(id);
            return r ? { id: r.id, level: r.level } : null;
          }).filter(Boolean),
          associatedFlows: associatedFlows.map((f) => ({
            id: f.id,
            name: f.title,
            type: 'happy-path',
            matchedSteps: allReqs
              .filter(r => r.parentId === f.id && r.level === 'ac')
              .filter(ac => (ac.relatedRequirementIds ?? []).includes(seedId))
              .map(ac => ({ sequence: ac.position ?? 0, actionSummary: ac.title })),
          })),
        };
      }

      // Include user-selected flows that weren't discovered via requirement associations
      const selectedFlowEntries: Record<string, unknown> = {};
      for (const fid of selectedFlowIds) {
        if (collectedFlowIds.has(fid)) continue; // already discovered
        const flowStory = requirementsById.get(fid);
        if (!flowStory || !flowStory.isFlow) continue;
        collectedFlowIds.add(fid);
        const flowACs = allReqs
          .filter(r => r.parentId === fid && r.level === 'ac')
          .sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
        selectedFlowEntries[fid] = {
          id: flowStory.id,
          name: flowStory.title,
          type: 'happy-path',
          source: 'user-selected',
          steps: flowACs.map(ac => ({
            sequence: ac.position ?? 0,
            actionSummary: ac.title,
            requirementIds: (ac.relatedRequirementIds ?? [])
              .filter((requirementId) => requirementsById.has(requirementId)),
          })),
        };
      }

      // Diff: what was introduced by the graph (not in original seed set)
      const introducedReqIds = [...collectedReqIds].filter((id) => !seedIds.includes(id));
      const introducedFlowIds = [...collectedFlowIds].filter((id) => !selectedFlowIds.includes(id));
      const introducedFlowsNames = introducedFlowIds
        .map((id) => allFlowStories.find((f) => f.id === id))
        .filter(Boolean)
        .map((f) => f!.title);

      rgqLog.info(`Graph expanded: +${introducedReqIds.length} related, +${introducedFlowsNames.length} flows, ${selectedFlowIds.length} user-selected`);
      if (introducedReqIds.length > 0) {
        rgqLog.info(`Introduced requirements: ${introducedReqIds.join(', ')}`);
      }
      if (introducedFlowsNames.length > 0) {
        rgqLog.info(`Introduced flows: ${introducedFlowsNames.join(', ')}`);
      }

      return {
        seedRequirementIds: seedIds,
        introducedRequirementIds: introducedReqIds,
        discoveredFlowIds: introducedFlowIds,
        selectedFlowIds,
        allFlowIds: [...collectedFlowIds],
        selectedFlows: selectedFlowEntries,
        graph: graphEntries,
      };
    },
  };
}

// ============================================================
// flow_detail_query (supports single or batch)
// ============================================================
export function makeFlowDetailQuery(
  projectId: string,
  repository: RequirementSkillRepository = requirementRepo,
  cacheScope = projectId,
): SkillDefinition {
  return {
    name: 'flow_detail_query',
    description:
      'Query full details of one or more business flows including each step, associated requirements, acceptance criteria, and action summaries. Use when the flow context in the user message is incomplete and you need full step-by-step details to derive flow conditions or design integration test cases. Pass a single flowId or an array of flowIds for batch query.',
    schema: z.object({
      flowId: z.union([z.string(), z.array(z.string())]).describe('A single flow ID or an array of IDs for batch query'),
    }),
    func: async (args) => {
      const rawId = args.flowId;
      const ids: string[] = Array.isArray(rawId) ? rawId : [rawId];
      const isBatch = ids.length > 1 || Array.isArray(rawId);
      const projectRequirements = repository.listByProject(projectId);
      const requirementsById = new Map(projectRequirements.map((requirement) => [requirement.id, requirement]));

      const fdqLog = Log.for('skill:flow_detail_query');
      const cached: string[] = [];
      const newIds: string[] = [];
      for (const id of ids) {
        const key = scopedCacheKey(cacheScope, id);
        const flow = requirementsById.get(id);
        const isAvailable = Boolean(flow?.isFlow && flow.status === 'APPROVED');
        if (isAvailable && flowDetailCache.has(key)) { cached.push(id); } else { newIds.push(id); }
      }
      if (cached.length > 0) {
        fdqLog.kv('cache', `hit ${cached.length}, new ${newIds.length}`);
      } else if (newIds.length > 0) {
        fdqLog.info(newIds.length > 1 ? `Batch querying ${newIds.length} flows` : `Querying flow ${newIds[0]}`);
      }

const queryOne = (flowId: string) => {
        const cacheKey = scopedCacheKey(cacheScope, flowId);
        const flowStory = requirementsById.get(flowId);
        if (!flowStory || !flowStory.isFlow || flowStory.status !== 'APPROVED') {
          // 防呆：id 存在但不是可查 flow story 时，给出 actionable 提示（LLM 常误传 flow AC id）。
          const hint = flowStory && !flowStory.isFlow
            ? `"${flowId}" exists but is NOT a business flow story. Pass a flow story ID (isFlow=true, e.g. the parent story id), not a flow AC id or a regular requirement id.`
            : flowStory?.isFlow && flowStory.status !== 'APPROVED'
              ? `"${flowId}" is a flow story but its status is "${flowStory.status}"; only APPROVED flows are queryable.`
              : undefined;
          const errResult = hint
            ? { error: OWNERSHIP_SAFE_FLOW_ERROR, _hint: hint }
            : { error: OWNERSHIP_SAFE_FLOW_ERROR };
          flowDetailCache.set(cacheKey, errResult);
          return errResult;
        }

        const flowACs = projectRequirements
          .filter(r => r.parentId === flowId && r.level === 'ac')
          .sort((a, b) => (a.position ?? 0) - (b.position ?? 0));

        const stepsWithDetails = flowACs.map((ac) => ({
          sequence: ac.position ?? 0,
          actionSummary: ac.title,
          requirements: (ac.relatedRequirementIds ?? []).flatMap((reqId) => {
            const req = requirementsById.get(reqId);
            if (!req) return [];
            const acs = projectRequirements
              .filter(r => r.parentId === reqId && r.level === 'ac')
              .map((ac) => ac.title);
            return [{
              id: req.id,
              title: req.title,
              level: req.level,
              acceptanceCriteria: acs,
            }];
          }),
        }));

        const result = {
          id: flowStory.id,
          name: flowStory.title,
          type: 'happy-path',
          description: flowStory.description,
          steps: stepsWithDetails,
        };
        flowDetailCache.set(cacheKey, result);
        return result;
      };

      // Query only new IDs
      for (const id of newIds) {
        queryOne(id);
      }

      // Build merged results
      const merged: Record<string, unknown> = {};
      let found = 0;
      for (const id of ids) {
        const cachedResult = flowDetailCache.get(scopedCacheKey(cacheScope, id));
        if (cachedResult && !(cachedResult as any).error) {
          merged[id] = cachedResult;
          found++;
        } else if (cachedResult) {
          merged[id] = cachedResult;
        }
      }

      if (newIds.length > 0) {
        fdqLog.info(`Found ${found}/${ids.length} flows (${cached.length} cached)`);
      }

      return isBatch ? merged : merged[ids[0]];
    },
  };
}

// ============================================================
// cross_epic_impact_query — query cross-epic dependency target details
// Returns only the requirement itself + direct dependencies, without
// recursing into children, to keep context bounded.
// ============================================================
export function makeCrossEpicImpactQuery(
  projectId: string,
  repository: RequirementSkillRepository = requirementRepo,
): SkillDefinition {
  return {
    name: 'cross_epic_impact_query',
    description:
      'Query the full details of a cross-epic reference target listed in the Global Context. Use ONLY when a cross-epic reference\'s title or relationType suggests a real coverage risk (e.g. shared data, shared state). Returns the target requirement\'s description, relatedRequirementIds, and parent — without recursing into its children, to keep context bounded.',
    schema: z.object({
      requirementId: z.string().describe('The cross-epic target requirement ID (from Global Context → Cross-Epic References)'),
    }),
    func: async (args) => {
      const id = String(args.requirementId);
      const log = Log.for('skill:cross_epic_impact_query');
      log.info(`Querying cross-epic target ${id}`);

      const projectRequirements = repository.listByProject(projectId);
      const requirementsById = new Map(projectRequirements.map((requirement) => [requirement.id, requirement]));
      const req = requirementsById.get(id);
      if (!req) {
        log.warn('Cross-epic target not found in current project');
        return { error: OWNERSHIP_SAFE_REQUIREMENT_ERROR };
      }

      const parent = req.parentId ? requirementsById.get(req.parentId) : undefined;
      // Do not return children to avoid context bloat; the analyst can call
      // requirement_detail_query separately if it needs them.
      const relatedRequirementIds = (req.relatedRequirementIds ?? [])
        .filter((relatedId) => requirementsById.has(relatedId));
      const result = {
        id: req.id,
        title: req.title,
        description: req.description,
        level: req.level,
        status: req.status,
        isFlow: req.isFlow ?? false,
        flowType: req.flowType ?? null,
        relatedRequirementIds,
        parent: parent ? { id: parent.id, title: parent.title, level: parent.level } : null,
      };
      log.kv('refs', relatedRequirementIds.length);
      return result;
    },
  };
}

// ============================================================
// previous_batch_conditions_query — query condition titles already
// generated for a given requirement. Call only when duplication is
// suspected, to avoid expanding full text every time.
// Factory function: requires runId to query pipelineRepo.
// ============================================================
export function makePreviousBatchConditionsQuery(
  runId: string,
  projectId: string,
  historyRepository: PreviousBatchSkillRepository = pipelineRepo,
  repository: RequirementSkillRepository = requirementRepo,
): SkillDefinition {
  return {
    name: 'previous_batch_conditions_query',
    description:
      'Inspect conditions already generated for a specific requirement in previous batches. Returns a qualified referenceId, condition id, title (truncated), category, and primary technique. Use the plain id for Analyst dependencies. Designer referencedComponentConditions use referenceId verbatim when supplied in availableComponentConditions.',
    schema: z.object({
      requirementId: z.string().describe('The requirement ID to check for existing conditions'),
    }),
    func: async (args) => {
      const id = String(args.requirementId);
      const log = Log.for('skill:prev_batch_conditions_query');
      log.info(`Querying previous-batch conditions for ${id} (runId=${runId})`);

      try {
        const run = historyRepository.getRun(runId);
        const ownedRequirementIds = new Set(
          repository.listByProject(projectId).map((requirement) => requirement.id),
        );
        const isCurrentProjectRequirement = ownedRequirementIds.has(id);
        if (!run || run.project_id !== projectId || !isCurrentProjectRequirement) {
          return { error: OWNERSHIP_SAFE_REQUIREMENT_ERROR, conditions: [] };
        }
        // §7.2 S3：读取侧归属复核 —— run.state 覆盖索引可能被旧版本污染（含他项目条目），
        // 返回前只保留仍属于当前项目的 requirementId 条目。
        const matched = loadCoverageIndex(runId).componentConditionsFor(id)
          .filter((c) => ownedRequirementIds.has(c.requirementId));
        // §5.2a：previous_batch_* 查询最多返回 MAX_BATCH_HISTORY_ITEMS 条。
        const cappedConditions = matched.slice(0, MAX_BATCH_HISTORY_ITEMS);
        const conditions = cappedConditions.map((c) => ({
          referenceId: `component:${c.requirementId}:${c.id}`,
          id: c.id,
          title: c.condition.slice(0, 120),
          category: c.category,
          primaryTechnique: c.primaryTechnique,
        }));
        log.kv('conditions', conditions.length);
        return { requirementId: id, conditions };
      } catch (e: any) {
        log.warn(`Failed to query previous-batch conditions: ${e?.message ?? e}`);
        return { conditions: [], error: 'Previous-batch conditions are unavailable' };
      }
    },
  };
}

// ============================================================
// previous_batch_cases_query — query finalTestCase titles already
// generated for a given requirement. Called by the Designer when
// cross-batch case duplication is suspected, to avoid regenerating
// identical cases.
// Factory function: requires runId to query pipelineRepo.
// ============================================================
export function makePreviousBatchCasesQuery(
  runId: string,
  projectId: string,
  historyRepository: PreviousBatchSkillRepository = pipelineRepo,
  repository: RequirementSkillRepository = requirementRepo,
): SkillDefinition {
  return {
    name: 'previous_batch_cases_query',
    description:
      'Inspect the test case titles and test levels already generated for a specific requirement in previous batches. Use ONLY when you suspect a new draft case might duplicate an existing one. Returns case title (truncated), testLevel, and conditionId for that requirement.',
    schema: z.object({
      requirementId: z.string().describe('The requirement ID to check for existing cases'),
    }),
    func: async (args) => {
      const id = String(args.requirementId);
      const log = Log.for('skill:prev_batch_cases_query');
      log.info(`Querying previous-batch cases for ${id} (runId=${runId})`);

      try {
        const run = historyRepository.getRun(runId);
        const ownedRequirementIds = new Set(
          repository.listByProject(projectId).map((requirement) => requirement.id),
        );
        const isCurrentProjectRequirement = ownedRequirementIds.has(id);
        if (!run || run.project_id !== projectId || !isCurrentProjectRequirement) {
          return { error: OWNERSHIP_SAFE_REQUIREMENT_ERROR, cases: [] };
        }
        // §7.2 S3：读取侧归属复核 —— 只返回仍属于当前项目的 requirementId 条目。
        const matched = loadCoverageIndex(runId).casesFor(id)
          .filter((c) => ownedRequirementIds.has(c.requirementId));
        // §5.2a：previous_batch_* 查询最多返回 MAX_BATCH_HISTORY_ITEMS 条。
        const cappedCases = matched.slice(0, MAX_BATCH_HISTORY_ITEMS);
        const cases = cappedCases.map((c) => ({
          title: c.title.slice(0, 120),
          testLevel: c.testLevel,
          conditionId: c.conditionId,
        }));
        log.kv('cases', cases.length);
        return { requirementId: id, cases };
      } catch (e: any) {
        log.warn(`Failed to query previous-batch cases: ${e?.message ?? e}`);
        return { cases: [], error: 'Previous-batch cases are unavailable' };
      }
    },
  };
}

function scopedCacheKey(projectId: string, id: string): string {
  return `${projectId}\0${id}`;
}

// ============================================================
// draft_case_detail_query — pull one draft case's full text on demand.
// Quality's user message carries a compact per-case summary (no steps/
// preconditions/testData text) to avoid re-serializing the Designer's
// output verbatim (token bloat). When F17 anti-redundancy, correctness,
// or step-atomicity review needs the exact text, the LLM pulls it here.
// ============================================================
export function makeDraftCaseDetailQuery(
  draftCases: Array<{
    id: string;
    title: string;
    conditionId: string;
    requirementId: string;
    testLevel: string;
    techniqueApplied: string;
    coveredConditions: string[];
    referencedComponentConditions: string[];
    preconditions: string[];
    testData: string[];
    steps: Array<{ stepNumber: number; action: string; expected: string; intent?: unknown }>;
    tags: string[];
    selfReview?: unknown;
  }>,
): SkillDefinition {
  const byId = new Map(draftCases.map((d) => [d.id, d]));
  return {
    name: 'draft_case_detail_query',
    description: 'Pull the FULL text of draft test cases (all steps, preconditions, testData, intent, tags) by case id. In Mode A, batch only the case IDs you need to inspect. In Mode B, pass all draft case IDs in one array before writing the full final cases.',
    schema: z.object({
      caseId: z.union([z.string(), z.array(z.string())]).describe('A single draft case id (e.g. "TC-001") or an array of ids'),
    }),
    func: async (args) => {
      const rawId = args.caseId;
      const ids: string[] = Array.isArray(rawId) ? rawId : [rawId];
      const isBatch = ids.length > 1 || Array.isArray(rawId);
      const result: Record<string, unknown> = {};
      let found = 0;
      for (const id of ids) {
        const draft = byId.get(id);
        if (draft) {
          result[id] = draft;
          found++;
        } else {
          result[id] = { error: `Draft case "${id}" not found in the current batch` };
        }
      }
      Log.for('skill:draft_case_detail_query').kv('cases', `${found}/${ids.length}`);
      return isBatch ? result : result[ids[0]];
    },
  };
}
