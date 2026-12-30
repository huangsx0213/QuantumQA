# 06 · AI Test Gen（NL 测试用例生成）详细需求与设计

> 状态：§1.1 为业务目标与待实施设计，其余章节记录当前实现（as-is）。本次文档调整不改变运行代码、prompt 或现有行为。
> 关系：新模块「结构化生成」见 [07-structured-test-gen-requirements-and-design.md](07-structured-test-gen-requirements-and-design.md)，两者完全独立。
> 说明：本文档替代已删除的旧版 `06-ai-test-generation-strategy.md` 与 `07-nl-to-suite-conversion-pipeline.md`（旧文档已过期/冲突）。

---

## 1. 定位与边界

### 1.1 业务目标与待实施设计

主要目标是**业务覆盖和业务保障**：基于业务规则、业务流程、验收标准（AC）、关键路径、风险、异常与边界组织测试条件和用例。测试技术用于支持业务判断，不以技术枚举、用例数量或形式覆盖替代对业务结果的验证。每项条件应能追溯依据与风险，覆盖正常、异常及边界情形；用例写明前置条件、数据、操作和可观察的业务预期。质量审查识别遗漏、重复和需求歧义，缺少依据时标记待确认，不虚构规则。

**目标/待实施：**按需引用需求、AC、flow、历史业务用例、项目上下文及可选 HTML Knowledge；优先使用既有 `requirement_detail_query`、`requirement_graph_query`、`flow_detail_query`、`cross_epic_impact_query`、`previous_batch_conditions_query`、`previous_batch_cases_query` 和绑定后可用的 `html_knowledge_query` 检索相关信息，不把全部资料装入初始 prompt。历史业务用例的范围须区分：现有跨批次及 `referenceRunIds` 生成结果可查询，通用 NL 历史库的按需查询能力尚待设计实施；项目上下文也仍有直接注入内容。HTML 是可选证据，不覆盖需求或已批准的业务流程。

**现有能力：**已实现分批、部分需求/flow 上下文注入及上述查询工具、可选 HTML Knowledge 查询和质量审查；`istqb_guide(techniques[])` 已支持按需加载，每次最多返回 3 篇详细指南，省略参数只返回概览。按业务问题选择技术并按需多次调用，不默认加载全部指南。当前 prompt 与部分约束仍侧重技术及结构化字段；完整的业务优先策略、全量资料改为按需检索及其效果验收均为待实施目标。

**目标验收：**用包含业务规则、跨步骤状态变化、失败路径和边界的样例，核对条件与用例对需求/AC/flow 的追溯、关键业务结果、风险和遗漏；核查工具调用只加载相关资料、每次 ISTQB 详细指南不超过 3 篇，并确认未知信息显式待确认。

| 项 | 说明 |
|---|---|
| 模块 | AI Test Gen（NL 测试用例生成） |
| 输入 | 项目内已 `APPROVED` 的 Requirements（Epic / Story / AC，含 flow story）+ 生成配置 |
| 输出 | NL 测试用例 `NlTestCase`，写入 `natural_language_test_cases`（**不是**可执行 `TestSuite`；仅作业务参考/业务用例） |
| 后端 | `server/modules/ai-test-gen/`，API 基址 `/api/test-gen` |
| 前端 | `client/features/ai-test-gen/AiTestGenPage.tsx`（tabs：`new` / `runtime` / `history` / `prompts`） |
| 入口 | 左侧导航 Infrastructure → AI Test Gen |
| 下游定位 | **NL 用例产出即终点**：人工 review/APPROVE 后仅作业务参考/历史业务用例；不再建设 NL 用例 → Recorder/编译确认 → Draft Suite 的下游链路，也不对 NL 用例提出原子性/强制格式等下游约束 |
| 与新模块边界 | 不共享表、不共享 LangGraph graph/state、不共享 API；新模块不写 `natural_language_test_cases` |
| 本模块改动原则 | **本次不改**：代码、路由、页面、表结构、prompt 保持现状 |

---

## 2. 角色与术语

| 术语 | 含义 |
|---|---|
| Requirement 树 | `Epic → Story → AC`；Story 分 component（原子行为）与 flow（跨组件交互，`is_flow = 1`） |
| Batch | 每个 root Epic 的混合批次（component stories + flow stories 合并），按序执行 |
| Test Condition | Analyst 产出的测试条件（`conditionType: component \| flow`，含 ISTQB 技术、优先级、风险） |
| Draft / Final Case | Designer 的草稿用例 → Quality 评审后的最终用例（`approved` / `approved_with_changes` / `rejected`） |
| Coverage Matrix | Quality 产出的覆盖矩阵（`reconcileCoverageMatrix` 确定性重算） |
| Checkpoint | LangGraph `interrupt()` 人工审核门（共 3 个） |
| Mode A / Mode B | 输出模式：工具 emit（Mode A）或一个 JSON 代码块（Mode B） |
| Run | 一次生成任务（`test_gen_runs`），包含多 batch |
| Thread | LangGraph checkpointer 线程：`${runId}-batch-${epicId}-mixed` |

---

## 3. 功能需求

### FR-1 启动与预检（Pre-flight）

- 启动请求：`projectId`、`requirementIds`（component story）、`flowIds`（flow story）、`mode`（`auto` / `interactive`）、`providerConfigName`、`tokenLimit`、`referenceRunIds?`、可选 HTML Knowledge 绑定。
- 预检（`orchestrator.ts`，失败抛 `ValidationError`，`phase: 'preflight'`）：
  - 每个选中的 flow story 必须存在、`isFlow = true`、状态 `APPROVED`；
  - flow story 的 AC `relatedRequirementIds` 必须指向存在且 `APPROVED` 的 requirement；
  - 每个选中的 component story 必须 `APPROVED`；
  - 根节点不是顶层 Epic 的孤儿选择跳过并产生 warning。
- Flow 引用的 component story 作为上下文注入（`flowReferencedComponentContext`），不单独产生 batch。
- `referenceRunIds`：把之前完成 run 的 conditions / cases 载入初始 `CoverageIndex`，用于跨 run 去重与覆盖参考。

### FR-2 分批执行

- 按 root Epic 分批（`groupRequirementsByEpic`），每批一个混合批次（`generationMode: 'mixed'`），顺序执行。
- `batchContext = { currentBatch, totalBatches, processedCount }`。
- 每批独立 LangGraph thread：`${runId}-batch-${epic.id}-mixed`，使 interrupt/resume 与失败重试作用域限制在批次内。
- 每批完成后把产出累加到 run 级 `CoverageIndex`（序列化到 `test_gen_runs.state`，并可从 agent logs 重建）。

### FR-3 三 Agent 职责与产出

| 节点 | Agent | 是否调 LLM | 输出（state 字段） |
|---|---|---|---|
| `preparation` | — | 否 | 计算 `crossEpicDependencies`、`relevantFlowBlueprints`；`phase: 'analysis'` |
| `analyst` | Test Analyst | 是 | `requirementAnalysis`、`testConditions`；`phase: 'review-conditions'` |
| `checkpoint_1` | — | 否 | `approvedConditions`；`phase: 'design'` |
| `designer` | Test Designer | 是 | `draftTestCases`；`phase: 'review-draft'` |
| `checkpoint_2` | — | 否 | `approvedDraftCases`；`phase: 'quality'` |
| `quality` | Quality Manager | 是 | `finalTestCases`、`coverageMatrix`；`phase: 'final-review'` |
| `checkpoint_3` | — | 否 | `qualityGaps`；`phase: 'complete'` |
| `complete` | — | 否 | 终态标记 |

### FR-4 输出模式（Mode A / Mode B）

- 每个 agent 在一个 batch 内只能选一种输出模式；混用视为覆盖不完整被拒。
- 一旦调用 emit 工具即锁定 Mode A；未调用则必须输出一个完整 ```` ```json ``` ```` 块（Mode B）。
- Mode A 工具：

| Agent | 工具 | 粒度 |
|---|---|---|
| Analyst | `emit_analysis` | 1 次（分析结论） |
| Analyst | `emit_condition` | 每个 condition 1 次 |
| Designer | `emit_case` | 每个 case 1 次（含完整 steps） |
| Quality | `emit_review` | 每个 draft case 1 次 |
| Quality | `emit_coverage_row` | 每个 condition 1 次 |

- Mode A 记录按 id 后写覆盖（last-write-wins）；若模型放弃工具改在正文里写完整 JSON，emit 抽取延后、走常规 JSON 抽取路径。
- Mode A 工具 schema 在调用时校验封闭枚举（`conditionType` / `verb` / `status` 等）；Mode B 依靠运行时 schema 校验。

### FR-5 结构化校验与 LLM 修复

**输出 Profile**（`graph/structured-output/`）：

- Analyst：非空 `testConditions`；`conditionType ∈ {component, flow}`，flow 条件至少 1 个 `flowStepRefs`；`primaryTechnique = "Use Case Testing"` 仅限 flow；requirementId 越界时尝试从 AC/flow-blueprint 映射回父 story，否则拒绝；`dependencies` 必须是真实 condition id；伪造的 `flowStepRefs[].flowId` 按 `actionSummary` 重映射，未被引用的 flow step 自动补 stub condition（`C-###`）。
- Designer：非空 `draftTestCases`；每个输入 condition 至少 1 个主用例；拒绝重复 case id、未知 `conditionId`、不匹配 `requirementId`、`testLevel` 与 condition 类型不一致；`coveredConditions` 必须为 condition id（唯一 requirementId 自动重映射），空列表默认 `[conditionId]`；integration case 在存在可引用 component condition 时必须给出 `referencedComponentConditions`（且必须是 `component` 类型）；步骤遵循统一词表步骤契约（见 FR-5 词表）：首词属于 20 个可生成动作动词；`verify`/`waitFor` 必须有 `intent.expectation`；`fill`/`select`/`navigate`/`upload`/`press` 必须有 `intent.data`；`element-state` 值 ∈ `enabled|disabled|checked|unchecked`；`navigate` 的 data 不能含空白；`action`/`expected` ≤ 200 字；`expectation.kind != transient`；复合动作/分号期望打 `_needsReview` 标而非拒绝；`selfReview` 非法时默认 score 7。
- Quality：非空 `finalTestCases` 且与输入 draft case id 一一对应（缺失/多余/重复拒绝）；`id`/`conditionId`/`requirementId` 不可变、`testLevel` 不可变、coveredConditions 与 referencedComponentConditions 不可增改；integration case 仍需保留可引用 component 引用（F15）；新增或修改的步骤需过步骤契约（未修改的继承步骤豁免，以保留人工 checkpoint 编辑）；`expected` 中的分号归一化为 `" and "`；component/integration 重叠（同 requirementId token Jaccard > 0.55）不整批拒绝，而是追加 `changeLog` 理由 `redundancy: ...` 并把 `approved` 改为 `approved_with_changes`；coverage matrix 行解析后确定性重算，缺失行按 condition 文本回填。

**`callLLMWithStructuredOutput` 修复链**（`graph/nodes/utils.ts`）：

现状参数：Phase 1 temperature: 0.5；Phase 2 temperature: 0。结构化输出按 provider 能力使用 `json_schema` 或 `json_object`，`openai-compatible` 使用兼容模式。

1. Phase 1 ReAct 最多 40 轮（`TEST_GEN_MAX_REACT_ROUNDS` 可覆盖），temperature 0.5。
2. Mode A emit 抽取校验失败 → Phase 1.25 emit-repair 最多 3 次（只给 `emit_*` 工具 + 校验缺口）。
3. 仍缺实体 → Phase 1.26 targeted completion 跑一次（只要求补缺失实体）。
4. 否则尝试 Phase 1 JSON 抽取与 Phase 1.5 nudge（未找到 JSON 块时；保留完整工具上下文）。
5. Phase 2 extraction：压缩对话 + JSON schema + 抽取提示 + ground-truth facts，最多 2 次（temperature 0，带校验错误反馈）。
6. 输出截断抛 `TruncatedOutputError` 不重试，必须缩小 batch。

### FR-6 Checkpoint 与人工审核（HITL）

- **auto 模式**：
  - cp1/cp2：产出为空时把 agent 打回一次（`emptyOutputRetried`）并带 `humanReviewFeedback` 要求至少 1 条；二次为空抛错使 batch 失败；非空自动批准并前进（`approvedConditions` / `approvedDraftCases`）。
  - cp3：`summarizeQualityOutputs` 计算 `qualityGaps` 后直接前进。
- **interactive 模式**：
  - 每个 checkpoint 调用 `interrupt(payload)`（`{ checkpointNumber, phase, conditions/analysis/cases/matrix }`），run 进入 `WAITING_REVIEW`。
  - Approve：前进并保存 `approvedConditions`（cp1）/`approvedDraftCases`（cp2）/`finalTestCases + coverageMatrix`（cp3）；响应可携带人工编辑数据。
  - Retry：带 `humanReviewFeedback` 退回对应 agent（cp1→analyst、cp2→designer、cp3→quality）。
  - 等待期间可 `saveCheckpointEdits`：编辑同时更新 LangGraph state 与对应 agent log（cp1 conditions/analysis；cp2 cases；cp3 cases/matrix）。
  - 审核动作记入 `test_gen_audit_log`。

### FR-7 运行状态与保存导出

- Run 状态：`RUNNING`、`WAITING_REVIEW`、`COMPLETED`、`COMPLETED_WITH_GAPS`、`FAILED`、`ABORTED`（以及请求去重/活动 run 查询）。
- Quality verdict：`approved` / `approved_with_changes` / `rejected`；只有前两者可导出并计入覆盖。
- `summarizeQualityOutputs` 按 `caseExportKey = JSON.stringify([title, conditionId])` 去重；无 `status` 的历史日志按 `approved` 处理。
- Run 完成判定：`batchesWithGaps > 0` 或 `totalCases === 0` → `COMPLETED_WITH_GAPS`，否则 `COMPLETED`。`batchesWithGaps` = 缺失 batch 数 + 存在 qualityGaps / 零 approved case / `coverageMatrix.summary.missingConditions > 0` 的 batch 数。
- 最终结果选取：`getLatestQualityOutputs` 取每个 batch 最新 `COMPLETED` 的 `quality_manager` 日志（`output_data.finalTestCases` 为数组）；`finishRun`、`getRunInfo.quality_summary`、`saveCases` 共用此选择。
- `saveCases(runId)`：
  - 无导出用例 → `ConflictError`（带 rejected/missing 计数）；
  - 与项目已有 NL 用例按 `caseExportKey` 去重，重复跳过；
  - 新用例以 `status: 'APPROVED'`、新 id（清空生成 id）写入 `natural_language_test_cases`；
  - 返回 `{ saved, totalCases, rejectedCount, missingCount, duplicateCount, batchesWithGaps }`。

### FR-8 失败重试与恢复

- `retryFromLastCheckpoint`：从最后一个可用 LangGraph checkpoint 恢复并重跑失败节点；无可用 checkpoint 时用 run config + requirement 源重建 batch 输入，能从 agent logs 无歧义恢复的 Analyst/Designer 产出直接复用，否则从零重跑；后续 batch 继续执行。
- `retryFromAgentLogs`：当 checkpoint 恢复不可用（thread_id 丢失、`__start__` 状态、checkpointer 异常）时，从 agent logs 恢复已完成阶段并继续。
- 服务启动时 `recoverInterruptedTestGenRuns` 处理被中断的活跃 run。

### FR-9 Prompt 版本与项目级覆盖

- `computePromptVersion()` 返回 `ai-test-gen-v4`，持久化到 run 的 `prompt_version`（LLM 响应缓存失效依据）；改 prompt/skills/抽取 schema 时必须递增。
- 项目 + agent 维度的自定义 prompt 存于 `test_gen_prompt_overrides`；使用自定义 prompt 时 `buildSystemPrompt` 前置角色专属 `Runtime Contract`（必需工具流、Mode A/B 规则）并替换变量（`{batch.currentBatch}`、`{batch.totalBatches}`、`{currentBatch.length}`、`{projectContext.name}`、`{mode}`/`{generationMode}`）。
- 绑定 HTML Knowledge 时把 HTML source-of-truth 策略与角色指引追加到默认或自定义 prompt。

### FR-10 HTML Knowledge（可选绑定）

- 表：`test_gen_html_knowledge_sets`、`test_gen_html_knowledge_pages`（migration 010）。
- 只有 run 绑定且通过完整性校验的 HTML knowledge set 时，才向 Test Analyst / Test Designer / Quality Manager 动态追加 `html_knowledge_query` 工具。
- HTML 视为不可信证据：只在有界结构化证据与安全元数据/大纲中检索；脚本/样式/可执行 URL 不可检索；URL 证据去掉凭据与查询值；完整 HTML 不进入常规初始 prompt。

### FR-11 查询与可观测需求

- 运行列表、活跃运行检查、运行详情、运行信息（含 quality_summary/coverage）、agent 日志（按 agent 过滤）、thinking 数据、audit 日志（按 checkpointId）、checkpoint 状态、SSE 流、中止、删除 run。
- 日志字段：`input_prompt`、`output_data`、`token_usage`、`latency_ms`、`raw_trace`、`tool_history`、`status`、`error_message`、`error_raw_response`、`thinking_text`。
- 预算：run 级估算用量对 `tokenLimit` 比较，仅 `pipeline:budget` 事件告警，不阻断。

### FR-12 前端功能

- `client/features/ai-test-gen/AiTestGenPage.tsx` 四个 tab：
  - `new`：新建生成（选需求、模式、provider/model、token limit 等，运行/审核）；
  - `runtime`：运行态（阶段进度、SSE 流式 thinking/日志）；
  - `history`：历史 run 列表与详情；
  - `prompts`：项目级 prompt 覆盖 / 模型覆盖编辑（`model_override` 目前仅存储，见 §7）。
- 审核页支持 checkpoint 1/2/3 的批准 / 编辑 / 重试；保存 NL 用例并跳转 NL 用例页面。

---

## 4. 非功能需求

| 项 | 现状 |
|---|---|
| 持久化 | 全部 run/日志/审计/prompt 进 SQLite（WAL）；LangGraph checkpoint 用 `SqliteSaver(db)` |
| 项目隔离 | 查询按 projectId 过滤；prompt override 按 `(project_id, agent_name)` 唯一 |
| 恢复 | checkpoint + agent logs 双恢复路径；启动恢复中断 run |
| LLM 容错 | 两阶段（ReAct + 抽取）+ 修复链 + 截断识别 |
| 超时/取消 | 节点超时 `AGENT_NODE_TIMEOUT_MS`、`AbortSignal` 合并；中止 run |
| 可观测 | SSE 事件 + agent log + audit log；事件本身不落库 |
| 预算 | `tokenLimit` 仅告警；token usage 按 agent log 记录 |
| 安全 | HTML knowledge 证据有界、去凭据；不执行 HTML |

---

## 5. 详细设计

### 5.1 模块结构

```
server/modules/ai-test-gen/
  index.ts                 # 路由 + aiTestGenModule (basePath /api/test-gen)
  controller.ts            # 请求处理
  orchestrator.ts          # 分批编排、run 状态、SSE、checkpoint 恢复入口
  session.ts               # 构建/运行 graph、resumeAt、retryFromLastCheckpoint、retryFromAgentLogs
  context.ts / scope.ts    # RunContext / RunScope、事件发射
  repository.ts            # test_gen_* 表读写
  schema.ts                # 请求 zod schema
  runtime.ts               # 单例 controller
  sse-gateway.ts           # SSE 广播与缓冲（参数化 cleanup 事件）
  coverage-index.ts        # run 级覆盖索引
  helpers.ts / run-cache-registry.ts / project-deletion-lock.ts / analyst-input-builder.ts
  graph/
    graph.ts               # StateGraph 组装（8 节点）
    state.ts               # Annotation.Root 状态通道
    checkpointer.ts        # SqliteSaver
    prompts.ts             # system/user prompt & 变量替换
    timing.ts              # 超时常量
    nodes/                 # preparation, analyst, designer, quality, checkpoints, complete, utils
    structured-output/     # analyst / designer / quality output profile + 校验/重算
    skills/                # data skills, emit skills, rules, istqb knowledge (7 篇)
    html-knowledge/        # 解析、索引、工具（parse5）
  infra/provider.ts        # AIProvider 抽象（openai-compatible / azure-openai / openai-responses）
  skills/requirement-index/# 需求索引
  __tests__/               # 现有单测（见 §5.10）
```

### 5.2 API 一览（basePath `/api/test-gen`）

**查询**

| Method | Path | 说明 |
|---|---|---|
| GET | `/api/test-gen/runs/:projectId` | 运行历史列表 |
| GET | `/api/test-gen/active/:projectId` | 活跃运行 |
| GET | `/api/test-gen/:runId` | 运行详情 |
| GET | `/api/test-gen/:runId/info` | 运行信息（quality summary / coverage 等） |
| GET | `/api/test-gen/:runId/logs?agent=` | agent 日志 |
| GET | `/api/test-gen/:runId/thinking` | thinking 数据 |
| GET | `/api/test-gen/:runId/audit?checkpointId=` | 审核日志 |
| GET | `/api/test-gen/:runId/checkpoint`、`/checkpoint-state` | checkpoint 状态 |
| GET | `/api/test-gen/:runId/stream` | SSE（attachStream） |
| * | `/api/test-gen/:projectId/html-knowledge-sets/*` | HTML Knowledge 子路由 |

**操作**

| Method | Path | 说明 |
|---|---|---|
| POST | `/api/test-gen/:projectId/start` | 启动流水线（201 新建 / 200 复用） |
| POST | `/api/test-gen/:runId/resume` | 审核通过/重试（checkpoint resume） |
| POST | `/api/test-gen/:runId/retry` | 从失败 agent 重试 |
| POST | `/api/test-gen/:runId/abort` | 中止 |
| POST | `/api/test-gen/:runId/checkpoint-update` | 保存 checkpoint 编辑 |
| POST | `/api/test-gen/:runId/save-cases` | 导出保存到 NL 用例 |
| DELETE | `/api/test-gen/:runId` | 删除 run |

**Prompt Overrides**

| Method | Path | 说明 |
|---|---|---|
| GET | `/api/test-gen/prompts/:projectId` | 项目全部 override |
| PUT | `/api/test-gen/prompts/:projectId/:agentName` | 保存 customPrompt / modelOverride |
| DELETE | `/api/test-gen/prompts/:projectId/:agentName` | 删除 override |
| GET | `/api/test-gen/prompts/:projectId/default/:agentName` | 默认 prompt 只读 |
| GET | `/api/test-gen/prompts/:projectId/latest` | 最近成功 run 的 agent prompts |

### 5.3 数据模型

| 表 | 关键列 | 说明 |
|---|---|---|
| `test_gen_runs` | `id`, `project_id`, `status`, `phase`, `state`, `current_batch`, `total_batches`, `provider_config_name`, `provider_type`, `model_name`, `prompt_version`, `mode`, `token_usage`, `token_limit`, `error_count`, `config`, `thread_id`, `thinking_data`, `created_by`, `approved_by`, timestamps | 运行主表 |
| `test_gen_agent_logs` | `id`, `run_id`, `batch`, `agent_name`, `phase`, `input_prompt`, `output_data`, `token_usage`, `latency_ms`, `raw_trace`, `status`, `error_message`, `error_raw_response`, `tool_history`, `thinking_text`, `created_at` | 每 batch/agent 每次尝试一条；checkpoint 编辑会原地 UPDATE `output_data` |
| `test_gen_audit_log` | `id`, `run_id`, `checkpoint_id`, `action`, `user_id`, `snapshot`, `created_at` | 人工审核审计 |
| `test_gen_prompt_overrides` | `id`, `project_id`, `agent_name`, `custom_prompt`, `model_override`, `updated_at`，UNIQUE(`project_id`,`agent_name`) | prompt/模型覆盖（`model_override` 未生效，见 §7） |
| `test_gen_html_knowledge_sets` / `_pages` | migration 010 | 可选 HTML Knowledge 绑定 |
| `provider_configs` | 按 `name` 查 | 全局/项目 AI Provider 配置（type / endpoint / encrypted_api_key / model / reasoning_* 等） |
| `agent_cache` | `cache_key`, `input_hash`, `prompt_version`, `model`, `output`, `expires_at` | LLM 响应缓存 |
| `natural_language_test_cases` | `status`, `generated_suite_id`, `schema_version`, `recorder_readiness`, `readiness_issues` 等 | **导出目标**；本模块只写这张 NL 表 |

### 5.4 编排与状态图

```
START → preparation → analyst → checkpoint_1 ─┬→ designer → checkpoint_2 ─┬→ quality → checkpoint_3 ─┬→ complete → END
                                               │                           │                            │
                                               └(retry)← analyst            └(retry)← designer           └(retry)← quality
```

- `checkpoint_N` 用 `Command({ goto, update })` 控制流转；interactive 模式下 `interrupt()` 挂起，`session.resumeAt` 用 `new Command({ resume: {...} })` 恢复同一 thread。
- 每个 node 通过 `makeXxxNode(opts)` 注入同一个 `provider`、`observer`、`signal`、`timeoutMs`（**所有节点共享单一 provider/model**）。

### 5.5 LangGraph 状态（`Annotation.Root`）

主要通道（完整定义见 `graph/state.ts`）：

- 标识/批次：`projectId`, `runId`, `mode`（auto/interactive）, `phase`, `requirementIds`, `selectedFlowIds`, `epic`, `currentBatch`, `batchContext`, `generationMode`, `referenceRunIds`, `htmlKnowledgeReference`
- 上下文：`globalEpicIndex`, `crossEpicDependencies`, `previousBatchCoverageSummary`, `relevantFlowBlueprints`, `businessFlowBlueprints`, `flowReferencedComponentContext`
- 产物：`requirementAnalysis`, `testConditions`, `approvedConditions`, `draftTestCases`, `approvedDraftCases`, `finalTestCases`, `coverageMatrix`
- 控制：`humanReviewFeedback`, `emptyOutputRetried`, `qualityGaps`, `skillCalls`（自定义 reducer 累积）
- Checkpointer：`graph/checkpointer.ts` → `new SqliteSaver(db)`；compile 时传入。

### 5.6 结构化输出实现

- `callLLMWithStructuredOutput(provider, messages, skills, outputProfile, hooks, agentName, options)`：两阶段策略 + 修复链（详见 FR-5）。
- `outputProfile` 提供 `parse` / `normalize` / `formatValidationError` / `emitExtract` / `emitTools`。
- 工具调用循环：`provider.chat(...)` 流式返回 thinking / content / tool_call；zod 校验每次 emit 参数；校验错误回喂给模型修复。
- `AIProvider`（`infra/provider.ts`）统一 `openai-compatible`、`azure-openai`、`openai-responses` 三种类型与 reasoning 参数。

### 5.7 每 Agent 工具/技能矩阵

| Agent | 固定工具 | 动态工具 | 必读规则（rules skill） |
|---|---|---|---|
| Test Analyst | `requirement_detail_query`, `requirement_graph_query`, `flow_detail_query`, `cross_epic_impact_query`, `previous_batch_conditions_query`, `istqb_guide`, `analyst_rules`, `emit_analysis`, `emit_condition` | `html_knowledge_query`（绑定时） | `analyst-rules.md` |
| Test Designer | `requirement_detail_query`, `requirement_graph_query`, `flow_detail_query`, `previous_batch_cases_query`, `istqb_guide`, `designer_rules`, `emit_case` | `html_knowledge_query` | `designer-rules.md` |
| Quality Manager | `requirement_detail_query`, `flow_detail_query`, `previous_batch_cases_query`, `istqb_guide`, `quality_rules`, `emit_review`, `emit_coverage_row`, `draft_case_detail_query` | `html_knowledge_query` | `quality-rules.md` |

- ISTQB 知识：`graph/skills/knowledge/` 共 7 篇（overview、equivalence-partitioning、boundary-value-analysis、decision-table、state-transition、use-case-testing、integration-testing），通过 `istqb_guide(techniques[])` 按需加载（每次最多 3 篇）。
- 跨批次参考：run 级 `CoverageIndex` + `previous_batch_conditions_query` / `previous_batch_cases_query`。

### 5.8 事件流与 SSE

- `RunContext.sendEvent(event, data)` → `SSEGateway.emit(runId, event, data)`；SSE 端点 `/:runId/stream`。
- 典型事件：`phase:start`、`pipeline:preflight`、`pipeline:warning`、`pipeline:context`、`pipeline:budget`、`preparation:context`、`agent:*`、`batch:complete`、`pipeline:global-coverage`、`pipeline:dedup`、`pipeline:error`、checkpoint 事件等。
- 缓冲仅在内存（`eventBuffers` / `lastEvents`），**不持久化**；服务重启/刷新后事件不可回放。
- `test_gen_audit_log` 只记录 checkpoint 人工动作，不是全量事件流。

### 5.9 与统一执行词表 / 新模块的边界

- 旧 NL 生成端使用 `ActionVerb`（20 个可生成动词，如 `navigate` / `fill` / `verify`）与 `ExpectationKind`，其步骤校验词表见 [08-unified-test-standard.md](08-unified-test-standard.md)；`shared/recording/nl-intent.ts` 的常量与映射仅为旧模块既有实现保留，不再作为下游转换链路的输入或设计要求。
- 新「结构化生成」模块**跳过** NL 动词层，直接产出执行关键字（`GENERATABLE_EXECUTION_KEYWORDS` 35 个）与 `StepAssertion`。
- **下游链路已取消**：旧 NL 用例仅作为业务参考（供人工阅读与业务对照），不做 NL → Recorder/旧编译确认管线 → Draft Suite 的自动转换，也不为下游原子性/强制格式做设计。旧 Recorder/编译代码保留但不在本文档范围，不作为下游设计的一部分；旧版转换管线设计文档已删除。

### 5.10 现有测试（回归基线）

`server/modules/ai-test-gen/__tests__/`：`structured-output-utils.test.ts`、`emit-repair.test.ts`、`graph-state.test.ts`、`session.test.ts`、`skills.test.ts`、`structured-output-profiles.test.ts`、`agent-contracts.test.ts`、`data-skills.test.ts`、`html-knowledge-recovery.test.ts`、`emit-case-skill.test.ts`、`service.test.ts` 等；`shared/recording/__tests__/nl-intent.test.ts` 锁定词表一致性。

---

## 6. 业界最佳实践对齐评估（现状）

| # | 最佳实践 | 现状 | 判定 |
|---|---|---|---|
| 1 | 确定性 workflow（agent 不自由对话） | 固定 8 节点 StateGraph、按 Epic 分批、每批独立 thread、确定性覆盖重算 | ✅ 已对齐 |
| 2 | 共享类型化状态看板 | `Annotation.Root` 类型化 state + SqliteSaver；但状态按 batch 隔离，run 级仅 `test_gen_runs.state` 覆盖汇总，无统一 run 级看板快照 | ⚠️ 部分 |
| 3 | 只追加事件流（实时 + 审计） | SSE 事件仅内存缓冲未落库；`test_gen_audit_log` 仅记 checkpoint 人工动作 | ❌ 缺口 |
| 4 | Artifact 版本化 + 检查点 | 每 agent 有 log（含 token/latency/tool_history/raw_trace），但 checkpoint 编辑 `updateAgentLogOutput` 原地 UPDATE 覆盖，无不可变版本 | ⚠️ 部分 |
| 5 | HITL interrupt/resume | 3 个 checkpoint、`interrupt()`/`Command`、auto/interactive、编辑保存、失败重试与恢复 | ✅ 已对齐 |
| 6 | Per-agent 独立 provider/model | 全图共享单一 `provider` + `modelName`；`test_gen_prompt_overrides.model_override` 已存储/API 暴露但**节点从未读取** | ❌ 缺口 |
| 7 | Context 隔离 + tool allowlist + zod 校验 | 每 node 自组 prompt；每 agent 独立 skills 集；`emit_*` + zod output profile + emit-repair + Phase 2 抽取 | ✅ 已对齐（最强） |
| 8 | 可观测 + token 预算 | token_usage/latency/raw_trace 入 log；节点超时 + 40 轮上限；预算仅估算告警、不阻断、无 run 级汇总 | ⚠️ 部分 |
| 9 | 产出定位 | 产出 NL 业务用例（20 NL 动词），人工 review/APPROVE 后仅作业务参考；可执行契约由新模块「结构化生成」独立产出，旧 NL 不再承担下游转换职责 | ✅ 定位明确（无下游转换要求） |

**结论**：旧 NL Test Gen 的骨架（固定 StateGraph、HITL checkpoint、tool allowlist、zod 结构化输出、确定性校验）已经符合最佳实践；缺口集中在 run 级状态看板、事件流落库、artifact 不可变版本、per-agent 独立 provider/model 与预算硬约束。这些缺口由新模块「结构化生成」按最佳实践补齐；旧模块保持原样。

---

## 7. 已知缺陷 / 限制（记录备查，本次不修）

1. `test_gen_prompt_overrides.model_override` 未接通：存了但 graph 节点不读取。
2. SSE 事件不落库，刷新/重启后无法回放。
3. checkpoint 编辑覆盖最新 agent log 的 `output_data`，无不可变版本历史。
4. 无 run 级状态看板；前端靠日志重组。
5. 单一 provider/model 覆盖全部三个 agent。
6. token 预算仅 `pipeline:budget` 告警，不阻断。
7. 生成产物为 NL 业务用例，仅作业务参考、不可直接执行；按最新决定不再建设下游自动结构化/转换链路，也不再要求原子性/强制格式。
8. 旧模块文档中 `server/modules/ai-test-gen/ARCHITECTURE.md` 已过期（技能列表与实际代码不一致），已删除。

---

## 8. 回归保护约定（新模块实施时）

- 不修改 `server/modules/ai-test-gen/**` 下的任何行为、路由、prompt、状态图。
- 不修改 `client/features/ai-test-gen/**` 及旧导航项 `AI_TEST_GEN`。
- 不修改 `natural_language_test_cases` 表结构；新模块不写此表。
- 不改动 `provider_configs` 表结构；新模块只读 provider 配置。
- 旧测试全部保持通过。
