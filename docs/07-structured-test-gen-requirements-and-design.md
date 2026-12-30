# 07 · 结构化生成（Structured Test Gen）详细需求与设计

> 状态：**待 owner review**，评审通过后开工。
> 已移除 AI 驱动录制。本文规划的结构化生成直接产出可审核的可执行套件，作为该能力的替代方向；当前尚未实现，手动交互录制继续保留。
> 关系：旧 NL AI Test Gen 见 [06-nl-test-gen-requirements-and-design.md](06-nl-test-gen-requirements-and-design.md)（完全独立、不改动；其 NL 用例仅作业务参考）；统一执行词表/断言契约见 [08-unified-test-standard.md](08-unified-test-standard.md)。
> 本文档替代已删除的旧版 `07-nl-to-suite-conversion-pipeline.md`（旧路径与本文档冲突，已废弃）。

---

## 1. 背景、目标与边界

### 1.1 目标

输入「**参考需求 + 8 字段生成模板 + 多个 HTML 页面/片段**」，由 3 个独立配置的 agent（Analyst → Designer → Quality）协作，直接生成执行引擎可回放的 `TestSuite → TestCase[] → TestStep[]`（含 `StepAssertion`），经人工 review 确认后事务写入 `suites` / `suite_cases` / `case_steps`，并把元素写入 `project_pages` / `project_elements`。

### 1.2 硬边界

| 约束 | 内容 |
|---|---|
| 独立入口 | 左侧导航新增独立菜单项「**结构化生成**」；独立页面（标题 `Structured Test Gen`）；独立 API `/api/structured-test-gen` |
| 独立代码 | 后端 `server/modules/structured-test-gen/`；前端 `client/features/structured-test-gen/` |
| 旧模块不动 | 不修改 `ai-test-gen` 模块代码/路由/页面/表/图/state |
| 不写旧表 | 不写 `natural_language_test_cases`（NL 副产物本期完全不写） |
| 与旧 NL 的关系 | 旧 NL 用例仅作业务参考/业务用例；不设计、不建设「NL 用例 → Recorder/旧编译确认 → Draft Suite」下游链路，不要求旧 NL 用例满足原子性/强制格式 |
| URL 规则 | 表单只提供一个**登录 URL**（`startUrl`）作为 `goto` 起点；登录后的页面靠业务逻辑跳转，不要求每页 URL |
| 输入形态 | HTML 支持**多个页面/片段**；完整页面与局部片段（表单/模态框等）都支持 |
| 浏览器采集 | 「agent 启浏览器、用户操作一次采集元素」开关**二期再做**，本期纯 HTML 静态输入 |
| 异步 | 生成任务为异步 run：提交返回 `runId`，SSE + 轮询看进度 |
| HITL | 生成 → review 页面（可编辑/删除用例或步骤，套件名可改）→ 确认保存 |
| 历史 | 保留每次生成历史（输入、状态、产物、事件），可回看/重开 review |
| 透明落库 | LLM/tool 调用在事务外；确认保存时单事务写入，失败不残留 page/element/suite |

### 1.3 验收标准（owner 提供样例）

1. 给定样例（HTML + 参考需求 + 模板）能跑通：`新建生成 → 异步进度 → review → 确认保存`。
2. 保存后的 suite 可在 **Test Designer** 打开（名称、用例、步骤、断言、元素引用完整）。
3. **执行引擎回放通过**。
4. 旧 AI Test Gen 全部回归测试保持通过；`natural_language_test_cases` 无新增记录。

---

## 2. 角色与术语

| 术语 | 定义 |
|---|---|
| **Brief（生成模板）** | 8 字段：参考需求、登录 URL、本次测试范围、覆盖场景、期望结果、测试数据与前置条件、不包含/不测、补充说明 |
| **Page Input** | 一个页面或 HTML 片段：`{ pageName, html }`，一次 run 1..10 个 |
| **Element Candidate** | preparation 从 HTML 提取的交互元素（带 `elementRef`、锚点选择器、来源 existing/new） |
| **Condition** | Analyst 推导的测试条件（场景），扁平记录 |
| **Case / Step / Assertion** | Designer 产出的用例 / 步骤 / 断言；Step 的断言字段扁平化存在 `add_step` 入参 |
| **Assembly Board（拼装看板）** | 服务端按 `runId` 作用域的扁平记录集合（conditions / cases / steps / reviews），由工具调用逐条 append |
| **Artifact** | 不可变版本化产物（element_index / conditions / draft_cases / review vN / final_cases） |
| **Event** | 只追加事件（阶段、agent 起止、tool 调用、错误、review、保存等），落库供 SSE 回放与审计 |
| **Run** | 一次生成任务（`structured_gen_runs`） |
| **Review** | `WAITING_REVIEW` 状态下的人工审核与编辑 |

### Agent 定义

| Agent | key | 职责 | 产出 |
|---|---|---|---|
| 需求分析师 | `analyst` | 结合参考需求 + Brief（范围/覆盖场景/期望/数据/不包含/补充）+ ISTQB 知识 + 历史用例，推导测试场景与条件；自主推断用例数量与覆盖 | conditions（扁平） |
| 结构化设计师 | `designer` | 按条件 + 元素索引，直接产出结构化用例、步骤与断言 | cases + steps（含断言） |
| 质量审查员 | `quality` | 调用确定性校验，审查可执行性/覆盖/冗余，给出每条用例裁决 | reviews（verdict） |

---

## 3. 详细需求

### FR-1 导航、路由与页面结构

- `client/app/types.ts`：`AppTab` 新增 `'STRUCTURED_TEST_GEN'`。
- `client/app/navigation.ts`：Platform 分组新增 `{ tab: 'STRUCTURED_TEST_GEN', label: '结构化生成', icon: ... }`。
- `client/app/routing/routes.ts`：`registerRoute('STRUCTURED_TEST_GEN', StructuredTestGenPage, (ctx) => ({ currentProjectId: ctx.currentProjectId, onNavigateToTestBuilder: ... }))`。
- `client/app/App.tsx`：`TAB_QUERY_KEYS` 增加 `STRUCTURED_TEST_GEN: []`（或 suites/requirements 失效策略见前端设计）。
- 页面（`StructuredTestGenPage`）含 3 个 tab：
  1. `新建生成`：表单 + 提交 + 运行进度 + review + 保存；
  2. `生成历史`：历史 run 列表，点击查看/重开 review；
  3. `Agent 配置`：项目级每个 agent 的 provider/model 默认配置。

### FR-2 生成输入

#### 2.1 Brief（8 字段模板）

参考需求由前端选择已有 Requirement，后端按 `requirementId` 读取快照（title / description / ACs），不信任客户端文本。

| # | 字段 | API 字段 | 必填 | 约束 |
|---|---|---|---|---|
| 1 | 参考需求 | `requirementId` | 是 | 必须是项目内存在的 requirement；只读展示标题/描述/AC；作为业务参考 |
| 2 | 登录 URL | `startUrl` | 是 | 合法 `http(s)` 绝对 URL，≤ 2000 字符 |
| 3 | 本次测试范围 | `scope` | 是 | 1..4000 字符 |
| 4 | 覆盖场景 | `coverageScenes` | 否 | 多选集：`positive / negative / boundary / permission / all`（对应 正向/异常/边界/权限/全部）；`all` 与其他互斥；空数组 = 交给 AI 依 ISTQB 自主推断 |
| 5 | 期望结果 | `expectedResults` | 否 | ≤ 4000 字符 |
| 6 | 测试数据与前置条件 | `testDataPreconditions` | 否 | ≤ 4000 字符 |
| 7 | 不包含/不测 | `notIncluded` | 否 | ≤ 4000 字符 |
| 8 | 补充说明 | `notes` | 否 | ≤ 4000 字符 |

#### 2.2 HTML 页面输入

- `pages: Array<{ pageName: string; html: string }>`，1..10 项。
- `pageName`：1..100 字符；默认取 HTML `<title>`（trim 后），无则取上传文件名去扩展名，再无则 `页面 N`；用户可改；同一 run 内 pageName 不可重复（大小写不敏感）。
- `html`：1..500,000 字符（约 500 KB）；前端支持粘贴 textarea + 上传 `.html` / `.htm`（UTF-8 读取，前端校验类型与大小 ≤ 512 KB）；服务端做最终长度校验。
- 支持完整页面和局部片段（如单个表单/模态框）：解析按给定 HTML 子树进行，不要求 `<html>/<body>` 完整。
- 前端展示 HTML 预览只做转义文本/代码块，**禁止** `dangerouslySetInnerHTML` / iframe 注入。

### FR-3 Agent 独立配置（Provider / Model）

- 3 个 agent：`analyst` / `designer` / `quality`，各自独立配置 provider + model。
- 解析优先级（每个 agent 独立解析）：
  1. 本次 run 请求的 `agentOverrides[agent]`：`{ providerConfigName?, model?, reasoningEffort? }`（临时覆盖）；
  2. 项目级默认 `structured_gen_agent_configs` 行；
  3. 兜底：`provider_configs` 中该项目的 active 配置（`is_active = 1`，确定性取最新一条）。
- 最终解析结果快照存入 `structured_gen_runs.config_json`（含每个 agent 的 `providerConfigName`、`providerType`、`model`、`reasoningEffort`），之后修改默认配置不影响历史 run。
- 每个 agent 的 node 用自己解析出的 provider 配置独立创建 `AIProvider` 实例（复用 `ai-test-gen/infra/provider.ts` 的 provider 实现与配置解密逻辑；不复用其 graph）。
- 页面「Agent 配置」tab 读写项目级默认：`GET/PUT /api/structured-test-gen/:projectId/agent-configs[/:agentName]`。
- 返回给前端的配置只含 `providerConfigName`、`model`、`reasoningEffort`，**绝不**返回 API key。

### FR-4 元素处理与 Object Repository

#### 4.1 确定性解析（preparation 节点，无 LLM）

1. 用 `parse5` 解析每个 Page Input（复用仓库已安装 `parse5`）。
2. 提取交互/可断言候选元素：
   - `button`, `a[href]`, `input`（排除 `type=hidden`）, `select`, `textarea`, `[role]`, `[data-testid]`, `[contenteditable]`（去重同一 DOM 节点）。
3. 计算元素名 `name`（优先级）：
   `aria-label` > `aria-labelledby` 引用文本 > 关联 `<label for>` / 包裹 `<label>` > `placeholder` > 可见文本（button/a）> `title` > `name` 属性 > `id` > `tag + 序号` 兜底。
4. 生成锚点（**统一优先级，单测锁死**）：

| 优先级 | 来源 | selectorType | value 格式（供 `ui-executor.createLocator` 消费） | 备注 |
|---|---|---|---|---|
| 1 | `data-testid` | `getByTestId` | testid 原值（如 `login-submit`） | 唯一最佳 |
| 2 | `role` + 可访问名 | `getByRole` | `button[name="登录"]`（或 `button, {name: '登录', exact: true}`） | role 取显式 `role` 或标签隐含 role；可访问名按 4.1 规则计算（不含 placeholder 作为名） |
| 3 | 语义文本（唯一） | `getByText` | 可见文本 | **仅在给定 HTML 中唯一匹配时可用**；多匹配则降级到第 4 级 |
| 4 | CSS | `CSS` | `#id`（唯一）→ `[name="..."]`（唯一）→ 结构路径 `tag:nth-of-type(...)` 组合 | 结构路径按 DOM 位置构造，保证唯一 |

   - 多匹配处理：`getByText` 在同一 page HTML 内匹配到 >1 个可见元素时**禁用该锚点**并降级尝试 CSS；若最终无任何唯一锚点（罕见）→ 该候选元素标记 `disabled: true`，不可被 `add_step` 引用，并在 warnings 中说明。
   - 文本归一化：trim、折叠空白；敏感匹配不做模糊。
5. 与现有 Object Repository 对齐（只读预匹配，不写库）：
   - 页面匹配：`project_pages` 中同 `project_id` 且 `name`（trim 后大小写不敏感）相同的页面 → 复用（`pageSource: 'existing'`）；否则 `pageSource: 'new'`。
   - 元素匹配（同 page 内）：按 `selector_type + value` 或 `value` 精确匹配现有 `project_elements`；命中 → 复用该元素（`elementRef = existing element.id`、`source: 'existing'`，**不覆盖**已有 name/description/original_html）；未命中 → 候选新增（`elementRef = 'el-<n>'` 临时引用、`source: 'new'`）。
   - 同一 run 内跨 page 相同 selector/value：按 page 分别计算（元素归属 page）。
6. 生成 `element_index` artifact（v1）供前端 review 与 Designer `element_query` 使用；真实 DB 写入推迟到确认保存（`confirm` 单事务）。

#### 4.2 `target` 落库格式（唯一契约）

- **工具入参**：`add_step.target` 只接受 `elementRef`（本 run 元素索引中的 `elementRef`：现有元素 id 或临时 `el-N`）。`goto` 等页面级步骤不需要 target（见 4.3）。
- **落库**：`case_steps.target = project_elements.id`（元素 id 引用）。执行引擎 `ui-executor` 会按 `step.target` 先平铺匹配 `elements[].id`，命中后使用该元素的 `selectorType/value/locators` 定位；因此**不直接写裸选择器**，避免 role/text 类锚点失效和同名冲突。
- 同时写入 `case_steps.metadata.structuredGen = { pageId, pageName, elementName, selectorType, value }` 供排查；`case_steps.target` 与元素 id 严格一致。
- Validator 只接受能解析到本 run 元素索引（且 `disabled !== true`）的 `target`；否则报 `TARGET_NOT_FOUND` / `TARGET_DISABLED`。

#### 4.3 步骤动作规则（执行关键字直出）

- `action` 必须 ∈ `GENERATABLE_EXECUTION_KEYWORDS`（35 个，见 [08](08-unified-test-standard.md)），**不经过** NL `ActionVerb` 层。
- 首步由系统/Designer 生成登录入口 `goto`，`data = startUrl`；`goto` 不需要 `target`。
- 需要 `target` 的动作（校验用集合，实现取自 `shared/recording/nl-intent.ts` 执行契约与执行引擎 `ui-executor` 支持面）：`click`、`dblclick`、`rightClick`、`fill`、`clear`、`hover`、`scrollIntoView`、`selectOption`、`check`、`uncheck`、`toggle`、`dragTo`、`setInputFiles`、`press`、`assertVisible`、`assertInvisible`、`assertNotExist`、`assertAttribute`、`assertText`、`assertValue`、`assertDisabled`、`assertEnabled`、`assertChecked`、`assertUnchecked`、`waitForVisible`、`waitForHidden`、`extractVar` 等。
- 不需要 `target` 的动作：`goto`、`assertUrl`、`assertTitle`、`switchToWindow`、`acceptDialog`、`dismissDialog`、`waitForTimeout`（具体以执行引擎支持为准，单测锁表）。
- `fill` / `selectOption` / `goto` / `setInputFiles` / `press` 等按契约要求 `data`；`goto.data` 必须为 URL 且无空白。
- 断言字段（`assertSource` / `assertOperator` / `assertExpected` / `assertExpression` / `assertMessage`）枚举来自 `shared/contracts/index.ts` 的 `AssertionSource` / `AssertionOperator`：
  - `source` ∈ `AssertionSource`；`operator` ∈ `AssertionOperator`；
  - `expectedValue` 除 `EXISTS` / `NOT_EXISTS` 类外必填（`EXISTS`/`NOT_EXISTS` 可空）；
  - `assertExpression` 用于 `assertAttribute`（属性名）或 JSONPath/正则类表达式；
  - 每个 step 可带 1 条断言（扁平 `assert*` 字段）；Validator 生成 `StepAssertion.id = randomId('assert')`、`message`。

### FR-5 异步生成流程与状态机

#### 5.1 Run 状态

```
QUEUED → RUNNING → WAITING_REVIEW → (confirm) → SAVED
              │            │
              └── FAILED   └── ABORTED（用户中止）
```

- `phase`（`RUNNING` 时的子阶段）：`preparation` | `analyst` | `designer` | `quality` | `review`。
- `WAITING_REVIEW`：图在 `review_gate` 的 `interrupt()` 挂起。
- `SAVED`：确认保存成功，记录 `saved_suite_id`、`saved_at`。
- `FAILED`：任一节点异常/预算耗尽/超时等，记录 `error_message` 与事件。
- `ABORTED`：用户调用 abort；发出 AbortSignal，run 标记 `ABORTED`，不得再 confirm。
- 服务重启恢复：启动时把仍处于 `QUEUED`/`RUNNING` 的 run 标记为 `FAILED`（`error_code: 'INTERRUPTED'`）并追加事件；`WAITING_REVIEW` 保持可继续 review（artifact 已在库里）。

#### 5.2 启动与进度

- `POST /api/structured-test-gen/:projectId/runs` 请求体 = Brief + pages + agentOverrides；校验通过后创建 run（`QUEUED`）并立即返回 `201 { runId }`；后台异步启动 graph。
- 进度通道：
  - SSE：`GET /api/structured-test-gen/runs/:runId/stream`，支持从 `structured_gen_events` 按 `afterSeq` 重放后再订阅实时事件（断线重连不丢进度）；
  - 轮询兜底：`GET /api/structured-test-gen/runs/:runId` 返回状态/阶段/计数/最新事件 seq；
  - 事件查询：`GET /api/structured-test-gen/runs/:runId/events?afterSeq=`。
- 事件类型（`structured_gen_events.type`，只追加）：

| 类型 | payload 摘要 |
|---|---|
| `run_queued` / `run_started` | `{ runId }` |
| `phase_started` / `phase_completed` | `{ phase }` |
| `agent_started` / `agent_completed` / `agent_failed` | `{ agent, attempt, rounds, promptTokens, completionTokens, latencyMs }` |
| `tool_called` / `tool_failed` | `{ agent, tool, ok, ref?, error? }`（不记录完整 prompt/大参数，只记摘要） |
| `condition_added` / `case_added` / `step_added` / `review_added` | `{ ref }`（细粒度进度） |
| `artifact_saved` | `{ kind, version }` |
| `warning` | `{ code, message }` |
| `waiting_review` | `{ reviewVersion }` |
| `review_updated` | `{ version }` |
| `save_completed` | `{ suiteId }` |
| `run_failed` / `run_aborted` | `{ code?, message? }` |

- SSE event 名称：`event: <type>`，`data: { seq, type, payload, createdAt }`，`id: <seq>`。

### FR-6 Agent 工具协议（扁平化、`add_*`、无大 JSON）

#### 6.1 总则

1. **只走工具输出**：所有结构化产物由工具调用产生；取消旧 `callLLMWithStructuredOutput` 的 Mode B 大 JSON 与 Phase 2 抽取兜底；agent 最终文本回复不解析、不落库，只作简短总结。
2. **扁平化**：每个工具入参只有一层标量字段（或标量数组），不出现 `cases → steps → assertions` 嵌套大对象；逐条调用、逐条校验、逐条入拼装看板。
3. **一次一条 + 服务端拼装**：`add_condition` / `add_case` / `add_step` / `add_review` 每次提交一条记录，返回 `ref` 供后续引用；服务端确定性排序/关联/校验。
4. **单层返回**：成功 `{ ok: true, ref }`；失败 `{ ok: false, field?, message, code? }`，失败只影响该条，agent 仅需修正并重发该条。
5. **越权拒绝**：每个 agent 只能调用自己的 allowlist 工具；越权调用返回 `{ ok: false, code: 'TOOL_NOT_ALLOWED' }` 并记事件。
6. **串行**：同一 agent 的 tool call 按序串行处理；`add_step` 以 `(caseRef, stepIndex)` 为幂等键（重复提交同 index 视为覆盖修正）；`add_review` 以 `caseRef` 为幂等键（后写覆盖）；`add_condition` 以返回 ref 标识，不重复合并。
7. **预算与上限**：每 agent 设最大工具轮次与 token 预算（常量可配），超限中止并 `FAILED`；每工具入参 zod 校验 + 长度上限（见 6.2）。
8. **完成判定**：模型返回不带 tool call 的文本即结束该 agent 阶段；编排器随后跑确定性收尾校验（不是靠 finalize 工具）。

#### 6.2 工具清单（共 8 个）

| Agent | Tool | 入参（全部单层） | 返回 |
|---|---|---|---|
| **analyst** | `istqb_guide` | `{ techniques: string[] }`（1..3 项） | `{ guides: [{ name, content }] }`（从 `graph/skills/knowledge/` 7 篇知识库读取，截断有界） |
| | `history_cases` | `{ keyword?: string (≤100), limit?: number (1..10) }` | `{ cases: [{ title, stepsSummary }] }`（只读本项目历史用例，有界截断） |
| | `add_condition` | `{ title (1..200), category: 'positive'\|'negative'\|'boundary'\|'permission'\|'other', technique (1..80), priority: 'high'\|'medium'\|'low', rationale (1..500) }` | `{ ok: true, ref: 'condition-N' }` 或错误 |
| **designer** | `element_query` | `{ pageName?: string, keyword?: string }` | `{ elements: [{ ref, pageName, name, tag, selectorType, selectorValue }] }`（最多 30 条，仅 `disabled !== true`） |
| | `add_case` | `{ title (1..200), description? (≤500), conditionRefs?: string[] (≤5) }` | `{ ok: true, ref: 'case-N' }` 或错误（`conditionRefs` 必须存在） |
| | `add_step` | `{ caseRef, stepIndex (int ≥1), action (enum 35), target? (≤200), data? (≤2000), description? (≤200), assertSource?, assertOperator?, assertExpected? (≤500), assertExpression? (≤300), assertMessage? (≤200) }` | `{ ok: true, ref: 'step-N' }` 或 `{ ok:false, field, message }`（逐字段校验） |
| **quality** | `validate_cases` | `{}`（校验当前 run 拼装结果） | `{ ok: boolean, issues: [{ caseRef, stepRef?, code, message }], coverageGaps: [{ conditionRef?, reason }], summary: { caseCount, stepCount, assertionCount } }` |
| | `add_review` | `{ caseRef, verdict: 'approved'\|'approved_with_changes'\|'rejected', reason (1..500) }` | `{ ok: true }` 或错误（`caseRef` 必须存在） |

**`add_step` 的断言字段**：`assertSource` ∈ `AssertionSource`；`assertOperator` ∈ `AssertionOperator`；若给了任一断言字段则必须至少给出合法 source+operator；`assertExpected` 对 `EQUALS/CONTAINS/NOT_EQUALS/NOT_CONTAINS/MATCHES_REGEX/GREATER_THAN/...` 等必填，`EXISTS/NOT_EXISTS` 可空；`assertExpression` 对 `assertAttribute` 等必填。

**校验失败码（示例）**：`ACTION_INVALID`、`TARGET_REQUIRED`、`TARGET_NOT_FOUND`、`TARGET_DISABLED`、`DATA_REQUIRED`、`ASSERT_SOURCE_INVALID`、`ASSERT_OPERATOR_INVALID`、`ASSERT_EXPECTED_REQUIRED`、`CASE_NOT_FOUND`、`STEP_INDEX_INVALID`、`CONDITION_NOT_FOUND`、`DUPLICATE_REVIEW` 等。

#### 6.3 Agent 上下文

- 每个 agent 的 user message 只包含其所需上下文（上下文隔离）：
  - analyst：reference requirement 快照（title/description/AC）、Brief 字段、页面名列表（不含完整 HTML）、输出工具与预算说明；
  - designer：Brief（startUrl/scope/expected/testData/notIncluded/notes）、conditions 列表（ref + title + category + technique + rationale）、页面名列表、可用工具说明（元素内容通过 `element_query` 按需查询）；
  - quality：Brief、conditions 列表、拼装后的 cases/steps 摘要 + 校验结果说明、工具说明；
  - 所有 agent 的 system prompt 包含：角色、扁平工具约定（一次一条、禁止输出大段 JSON、禁止编造 ref/target）、动作词表（35 个）与断言枚举、预算/结束规则。
- 不把完整 HTML 灌入 prompt；Designer 通过 `element_query` 按页/关键词查询元素（返回有界 ≤30 条）。

### FR-7 Review（HITL）与确认保存

#### 7.1 Review 数据

- Quality 阶段结束后，服务端确定性汇总生成 **review artifact v1**（`kind='review'`），run → `WAITING_REVIEW`，发 `waiting_review` 事件。
- Review 内容（扁平存储 + API 组装返回）：
  - `suiteName`：默认 `[结构化] <需求摘要>`；需求摘要 = 参考需求标题（无则 `scope` 前 40 字符，去空白）；可在 review 修改（1..200）。
  - `elements`：元素索引（pageName, name, tag, selectorType, selectorValue, source existing/new, warnings）。
  - `cases`：每条用例 `{ caseRef, title, description, status: 'ready' | 'needs_review' | 'rejected', issues: [...], steps: [{ stepRef, stepIndex, action, targetRef, targetLabel, data, description, assertion? }], review?: { verdict, reason } }`。
  - `warnings`、`coverageGaps`、`tokenUsage`。
- 用例状态判定：
  - `needs_review`：validator 存在错误（如 target 非法、动作词表外、断言不完整、缺步骤等）；**不静默删除非法步骤**，整条用例标出问题；
  - `rejected`：Quality `verdict = rejected`；
  - `ready`：validator 通过且 Quality 未拒绝；
  - 确认保存时只写 `ready` 用例；至少要有 1 条 `ready` 用例，否则 409 `NO_READY_CASES`。`needs_review` / `rejected` 用例需用户在 review 中编辑修复或删除后才能保存（编辑保存后重新校验，合法且非 rejected 即变 `ready`；被删除的用例不落库）。

#### 7.2 Review 编辑

- `PUT /api/structured-test-gen/runs/:runId/review`，请求：
  ```json
  {
    "baseVersion": 1,
    "suiteName": "[结构化] 用户登录",
    "cases": [
      { "caseRef": "case-1", "title": "...", "description": "...",
        "steps": [
          { "stepRef": "step-1", "stepIndex": 1, "action": "goto", "targetRef": null, "data": "https://...", "description": "打开登录页",
            "assertion": null }
        ] }
    ]
  }
  ```
- 服务端行为：
  1. 校验 run 状态 `WAITING_REVIEW`，`baseVersion === 最新 review artifact version`，否则 409 `VERSION_CONFLICT`（返回最新版本）；
  2. 结构校验（zod）+ 完整 validator（动作词表、target 解析、断言合法、步骤非空、stepIndex 连续/排序归一化）；
  3. 对编辑后的用例重新定状态（`ready/needs_review/rejected`）；用户显式编辑过的 `rejected` 用例，若合法则置 `ready`（视为人工覆写审查结论），但仍记录原 Quality 结论；
  4. 写入新 review artifact `version = latest + 1`（append-only），更新 run 摘要计数，追加 `review_updated` 事件；
  5. 返回 `{ version, cases(状态含 issues), warnings }`。
- 允许操作：修改套件名；编辑/删除用例；编辑/新增/删除/调整步骤（新增步骤走同一 validator；步骤 `stepIndex` 服务端按提交顺序重排 0-based 落库）；编辑断言字段。元素表只读（本期不支持在 review 改 selector）。

#### 7.3 确认保存

- `POST /api/structured-test-gen/runs/:runId/confirm`，请求 `{ baseVersion }`：
  1. 校验状态为 `WAITING_REVIEW`（已是 `SAVED` 且 `saved_suite_id` 存在则幂等返回原结果；并发 confirm 用状态 CAS/单飞锁保护）；
  2. `baseVersion === 最新 review artifact version`，否则 409；
  3. 加载该版本 review artifact，跑最终 validator；只取 `ready` 用例；若 0 条 → 409 `NO_READY_CASES`；
  4. 通过 `Command({ resume: { action: 'confirm', reviewVersion } })` 恢复 LangGraph `review_gate` 挂起点；`save` 节点在**单个 SQLite 事务**内完成落库；
  5. 事务成功后 run → `SAVED`，记录 `saved_suite_id`，写 `final_cases` artifact 与 `save_completed` 事件；返回 `{ suiteId, caseCount, stepCount, elementCount }`。
- 落库规则（事务内，全部成功或全部回滚）：

| 目标表 | 写入规则 |
|---|---|
| `project_pages` | 按 `(project_id, name)` 大小写不敏感匹配已存在页面 → 复用其 id；否则插入新 id（沿用仓库现有 id 生成规范，如 `randomId('page')`/UUID）, `description = ''`, `position = max(position)+1` |
| `project_elements` | 对每个元素：按 `(page_id, value)` 已存在 → 复用其 id（不覆盖已有字段）；否则插入新 id（沿用仓库现有 id 生成规范）, `name, selector_type, value, description, original_html, page_url=null, metadata=JSON({ tag, role, type, source:'structured-gen' }), position=max+1` |
| `suites` | 新 id, `project_id`, `name = review.suiteName`, `description = '由结构化生成创建'`, `position = max+1` |
| `suite_cases` | 新 id, `suite_id`, `name`, `description`, `position`（0-based 顺序） |
| `case_steps` | 新 id, `case_id`, `step_group = 'main'`, `action`, `target = project_elements.id`（元素引用），`data = data ?? ''`, `description`, `assertions = JSON.stringify([StepAssertion])`（无断言则 `'[]'` 或 null，按现有 saveSuite 规范）, `wait_for_network = null`, `extractors = null`, `metadata = JSON({ structuredGen: {...} })`, `enabled = 1`, `position`（0-based） |
| `structured_gen_runs` | `status='SAVED'`, `saved_suite_id`, `saved_at`, `updated_at` |
| `structured_gen_artifacts` | 追加 `kind='final_cases'`, `version=latest+1`（实际落库成功后的最终用例） |
| `natural_language_test_cases` | **不写、不读**（旧 NL 用例仅作人工业务参考） |

- 落库复用/对齐现有 `suites/repository.ts` 的数据形状（`TestSuite/TestCase/TestStep/StepAssertion`）；save 节点报错则事务回滚、run 保持 `WAITING_REVIEW`、追加 `warning` 或 `run_failed`（可重试 confirm）。

### FR-8 生成历史

- `GET /api/structured-test-gen/:projectId/runs?limit=20&offset=0`（默认按 `created_at desc`）：
  返回 `{ items: [{ id, status, phase, createdAt, updatedAt, requirementTitle, scopeSnippet, suiteName, caseCount, savedSuiteId, errorMessage }], total }`。
- 历史详情：`GET /api/structured-test-gen/runs/:runId` 返回完整 run（input brief 摘要、resolved config、状态、事件最新 seq、active review 版本及 cases 状态、saved suiteId）。
- 可回看：`SAVED` 只读查看（含跳转 Test Designer 打开对应 suite）；`WAITING_REVIEW` 可重新打开 review 继续编辑/确认；`FAILED` 可查看错误与事件。
- 历史 run 保留输入/事件/agent logs/artifacts；不提供跨 run 自动去重（二期可加）。

### FR-9 安全、限额与失败处理

| 项 | 规则 |
|---|---|
| 输入限额 | Brief 各文本 ≤ 4000 字符；pages 1..10；单 page html ≤ 500,000 字符；pageName ≤ 100；`startUrl` http(s) ≤ 2000 |
| XSS | 前端所有 HTML/元素文本/属性渲染为 React 文本节点或 `<pre>` 转义显示，禁止 `dangerouslySetInnerHTML`、禁止 iframe 渲染用户 HTML；后端不执行 HTML、不发起页面请求（本期纯解析） |
| 事务边界 | LLM 调用、tool 执行、preparation 全部在事务外；只有 confirm 的 save 节点使用单事务写 `project_*`/`suites/suite_cases/case_steps`/run 状态 |
| 事务失败 | 全部回滚；不残留 page/element/suite；run 保持 `WAITING_REVIEW` 并可重试 confirm |
| 并发 | confirm 单飞（run 状态 CAS）；`PUT review` 按 `baseVersion` 乐观锁；重复确认幂等返回已有 suiteId |
| 预算 | 每 agent 最大工具轮次（analyst 30 / designer 120 / quality 30，常量可配）+ 每 run token 预算（默认 500,000，可配）；超限→中止/FAILED 并记事件；`structured_gen_agent_logs.token_usage` 记录每次调用用量 |
| 超时 | 单次 LLM/工具调用超时与 agent 节点超时（常量可配），超时触发 abort 并 FAILED |
| 脱敏 | 日志不记录 API key；`structured_gen_runs.config_json` 只存 providerConfigName/model，不存密钥；工具入参中的 `data`（测试数据）可按现有日志规范存储 |
| 404/校验 | 不存在的 project/requirement/providerConfigName → 400/404；敏感参数不回显内部路径 |

### FR-10 不在本期范围

- 浏览器采集开关（agent 启动浏览器、用户操作一次后采集元素/DOM）→ 二期。
- NL case 副产物写入 `natural_language_test_cases` → 不写。
- 旧 NL AI Test Gen 的任何改动（旧 NL 用例仅作业务参考，不做自动转换/接入）；旧 Recorder / 旧编译确认管线不在本期范围（不设计、不修改）。
- 元素在 review 中修改 selector / 手改元素仓库。
- 跨 run 用例去重、suite 更新（每次 confirm 新建 suite）。

---

## 4. 总体设计

### 4.1 模块结构（拟新增）

```
server/
  migrations/015_add_structured_test_gen.ts        # 5 张新表
  modules/structured-test-gen/
    index.ts            # module { basePath: '/api/structured-test-gen', router }
    router.ts           # 路由
    controller.ts       # 请求校验/响应/编排入口
    schema.ts           # zod 请求/响应 schema + 限额
    runtime.ts          # 单例 controller / runtime（注册 recovery）
    repository.ts       # 新表 + 落库事务（saveStructuredReview 等）
    html-parser.ts      # parse5 → ElementCandidate[]（纯函数）
    selector.ts         # 锚点优先级/唯一性/元素命名（纯函数）
    validator.ts        # 动作词表/target/断言/用例状态判定（纯函数）
    assembler.ts        # 扁平记录 → ReviewCase[] / TestSuite 结构；覆盖缺口计算
    prompts.ts          # 3 agent system/user prompt 构建
    tool-agent.ts       # runToolAgent：工具调用循环 + zod 校验 + 预算/超时 + 日志
    tools/
      index.ts          # 工具注册与 allowlist
      context.ts        # run 级工具上下文（assembly board / element index / knowledge / history）
      istqb-guide.ts    # 读 7 篇 knowledge md（有界截断）
      history-cases.ts  # 历史用例查询（suites/suite_cases/case_steps，只读）
      element-query.ts
      add-condition.ts / add-case.ts / add-step.ts / add-review.ts / validate-cases.ts
    graph/
      graph.ts          # StateGraph：preparation → analyst → designer → quality → review_gate → save → END
      state.ts          # Annotation.Root（structured 专用）
      checkpointer.ts   # SqliteSaver(db)（thread: structured-<runId>）
      nodes/
        preparation.ts  # 无 LLM：解析 HTML + 元素仓库匹配 + element_index artifact
        analyst.ts
        designer.ts
        quality.ts
        review-gate.ts  # interrupt() 等待 review；resume 后带 reviewVersion 跳 save
        save.ts         # 单事务落库 + artifact + 状态
    events.ts           # append-only 事件写入 + SSE 广播/回放
    artifacts.ts        # 不可变 artifact 写入/读取
    recovery.ts         # 启动恢复：QUEUED/RUNNING → FAILED(INTERRUPTED)
    __tests__/
client/
  features/structured-test-gen/
    StructuredTestGenPage.tsx     # 页面（tabs: 新建生成 / 生成历史 / Agent 配置）
    NewRunPanel.tsx               # 需求+模板+HTML 表单
    RunProgress.tsx               # SSE/轮询进度时间线
    ReviewPanel.tsx               # review 编辑（套件名/用例/步骤/断言）+ 确认保存
    HistoryPanel.tsx              # 历史列表/详情
    AgentConfigPanel.tsx          # 项目级 per-agent provider/model 默认配置
    types.ts
  shared/services/api.ts          # 新增 structuredTestGen 客户端方法
```

注册点：
- `server/app/registerRoutes.ts`：`modules` 数组新增 `structuredTestGenModule`。
- `client/app/types.ts` 新增 `STRUCTURED_TEST_GEN`；`navigation.ts` 新增菜单项；`routing/routes.ts` 注册；`App.tsx` 的 `TAB_QUERY_KEYS` 新增 key；「在 Test Designer 打开」预选 suite 可按现有导航机制设计最小适配。

### 4.2 架构图

```
POST /:projectId/runs
   │  zod validate → insert structured_gen_runs (QUEUED) → return runId
   ▼ (async)
LangGraph StateGraph (thread structured-<runId>)
   preparation (no LLM) ── parse5 HTML → selector anchors → repo match → artifact element_index v1
        │
        ▼
   analyst  ── tools: istqb_guide / history_cases / add_condition ──► assembly board + artifact conditions
        │
        ▼
   designer ── tools: element_query / add_case / add_step ───────────► assembly board + artifact draft_cases
        │
        ▼
   quality  ── tools: validate_cases / add_review ───────────────────► reviews + artifact review v1
        │
        ▼
   review_gate (interrupt)  ◄── PUT /runs/:runId/review (review v2..vN, 人工编辑)
        │  resume on POST /runs/:runId/confirm { reviewVersion }
        ▼
   save (single transaction) ── project_pages/project_elements/suites/suite_cases/case_steps + run SAVED + artifact final_cases
        │
        ▼
      END

旁路：structured_gen_events（append-only）→ SSE / 回放；structured_gen_agent_logs（每 agent 一次）；structured_gen_artifacts（不可变版本）
```

### 4.3 LangGraph 设计

- 独立 `Annotation.Root` 状态（`graph/state.ts`），不复用旧模块通道：
  - `runId`, `projectId`
  - `phase`: `'preparation' | 'analyst' | 'designer' | 'quality' | 'review' | 'save'`
  - `brief`（8 字段 + requirement 快照摘要）、`pageMeta`（页面名列表，不含完整 HTML；原始输入从 `structured_gen_runs.input_json` 读取）
  - `elementIndexArtifactId` / `conditionsArtifactId` / `draftArtifactId` / `reviewArtifactId`（当前 review 版本）
  - `counts`: `{ conditions, cases, steps, assertions }`
  - `resolvedAgents`（三 agent 的 provider/model 快照）
  - `warnings`: string[]、`error`?: string
- 每个 LLM agent 节点用自己解析的 provider 配置构建 `AIProvider`，调用 `runToolAgent()`；节点入口/出口写 agent log、事件、状态。
- Checkpointer：`new SqliteSaver(db)`（复用 `graph/checkpointer.ts` 同类做法）；线程 `structured-<runId>`。
- `review_gate`：`const resume = interrupt({ type: 'review', runId, reviewVersion })`；恢复后校验 `action === 'confirm'` 与 `reviewVersion` 最新，写入 `reviewArtifactId` 后 `Command({ goto: 'save' })`。
- `save`：读取 review artifact → 最终校验 → 单事务落库 → 返回 `phase: 'done'` 并结束。

### 4.4 工具执行循环（`runToolAgent`）

```
loop (round < MAX_ROUNDS):
  response = provider.chat({ messages, tools: allowlist[agent], signal, timeout })
  累计 token usage（写 agent log / run usage）
  if response.toolCalls is empty:
     end loop → 阶段结束
  for call of response.toolCalls (串行):
     validate args zod
     if invalid → toolResult = { ok:false, field, code, message }（不抛错，回喂模型修正）
     else toolResult = handler(ctx, args)  // 可能再返回 { ok:false } 业务校验错
     append tool history / emit tool_called / tool_failed event
     append toolResult message to conversation
  直到无 tool call 或轮次/预算上限
budget exceeded → throw StructuredGenError('BUDGET_EXCEEDED') → run FAILED
```

- 模型收到的最终文本只写入 agent log 摘要；不解析为产物。
- 旧 `callLLMWithStructuredOutput` 不用于本模块；本模块只复用 `AIProvider` 接口（`infra/provider.ts`）及其流式/工具调用能力。

### 4.5 拼装与校验（确定性，服务端）

- **Assembly Board**：run 作用域内存 + 持久化源（工具调用即时写入 `structured_gen_artifacts` 的进行中记录或事件 + 节点结束写 artifact；实现选择：每个 `add_*` 同时 append 扁平记录到 run 级 `assembly_json` 缓冲并在阶段结束固化 artifact；崩溃可从事件/记录重建）。文档约定：扁平记录结构如下：
  - condition: `{ ref, title, category, technique, priority, rationale }`
  - case: `{ ref, title, description, conditionRefs }`
  - step: `{ ref, caseRef, stepIndex, action, targetRef?, data?, description?, assertion? }`
  - review: `{ caseRef, verdict, reason }`
- **组装**：按 case 分组、step 按 `stepIndex` 排序；`targetRef` 解析为元素候选；断言字段组装为 `StepAssertion`（校验时预生成 id 或 confirm 时生成）。
- **validator（纯函数）**：
  - `action ∈ GENERATABLE_EXECUTION_KEYWORDS`；否则 `ACTION_INVALID`；
  - 需要 target 的动作必须有可解析的 targetRef（存在且非 disabled）→ 否则 `TARGET_REQUIRED` / `TARGET_NOT_FOUND` / `TARGET_DISABLED`；
  - data 规则（`goto` URL 无空白；`fill`/`selectOption` 等按契约必填）；
  - 断言：`assertSource`/`assertOperator` 枚举合法、`EXISTS/NOT_EXISTS` 外的 expected 必填、`assertAttribute` 需 expression；
  - 用例粒度：任一关键错误 → 整条 case 状态 `needs_review` 并列出全部 issues（**绝不静默删除非法步骤**）；无错误且 Quality 未 rejected → `ready`；Quality rejected → `rejected`；
  - `coverageGaps`：每个 condition 至少被 1 条 case 的 `conditionRefs` 引用，否则报缺口（信息性，不阻断保存）。
- **覆盖矩阵/统计**：`summary = { caseCount, stepCount, assertionCount, readyCount, needsReviewCount, rejectedCount }`。

### 4.6 Selector 与元素仓库匹配

- 锚点优先级与唯一性规则见 FR-4.1；单测固化优先级表与多匹配降级分支：
  - example 1：`data-testid` 元素 → `getByTestId`；
  - example 2：仅有 `aria-label` + role → `getByRole`；
  - example 3：两个按钮同文本「提交」→ 禁用 `getByText`，降级到 CSS（`#id` / `[name]` / 结构路径）；
  - example 4：不存在 `data-testid`/role+name/唯一文本 → CSS 兜底；
  - example 5：与已有 repo 元素 value/type 相同 → `existing`，reuse id；不同 → `new` + `el-N`。
- 元素落库去重：`(page_id, value)` 存在即复用；同 run 内重复候选合并。
- 目标引用：工具入参 `target` 用 `elementRef`；落库 `case_steps.target = project_elements.id`（与 `ui-executor` 通过 id 平铺匹配元素并读取 selectorType/value/locators 的机制一致）。

### 4.7 事件流

- 表 `structured_gen_events`：`id`, `run_id`, `seq`（每 run 从 1 递增，UNIQUE(run_id, seq)）, `type`, `payload`(JSON), `created_at`。
- 写入与 SSE 广播同点触发（`events.ts`）；SSE 连接先按 `afterSeq`（或 `Last-Event-ID`）回放 DB 事件再订阅内存实时事件，避免丢事件；轮询详情接口返回 `lastEventSeq`。
- 所有事件只追加，不更新/删除。

### 4.8 Artifact 版本化

- 表 `structured_gen_artifacts`：`id`, `run_id`, `kind`, `version`, `data`(JSON), `created_at`, `created_by`（`system` / `user`），UNIQUE(`run_id`, `kind`, `version`)。
- kinds：`element_index`（v1）, `conditions`（v1）, `draft_cases`（v1）, `review`（v1 由 quality 后生成；人工编辑 v2..vN）, `final_cases`（v1 保存成功后的最终结构）。
- 只追加新版本，不 UPDATE 旧版本；`run.state_json` 仅存当前指针（最新 artifactVersion）与摘要计数。

### 4.9 数据库（migration 015）

`server/migrations/015_add_structured_test_gen.ts`（注册到 `migrations/index.ts`）：

```sql
CREATE TABLE IF NOT EXISTS structured_gen_runs (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'QUEUED',      -- QUEUED|RUNNING|WAITING_REVIEW|SAVED|FAILED|ABORTED
  phase TEXT NOT NULL DEFAULT 'preparation',
  requirement_id TEXT,
  input_json TEXT NOT NULL,                    -- brief + pages(html) + requirement snapshot
  config_json TEXT NOT NULL DEFAULT '{}',      -- resolved per-agent configs + limits
  state_json TEXT,                             -- pointers: artifact ids/versions, counts, usage
  suite_name TEXT,
  saved_suite_id TEXT,
  error_code TEXT,
  error_message TEXT,
  thread_id TEXT,
  prompt_version TEXT,
  created_by TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  saved_at TEXT
);

CREATE TABLE IF NOT EXISTS structured_gen_agent_logs (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES structured_gen_runs(id) ON DELETE CASCADE,
  agent_name TEXT NOT NULL,                    -- analyst|designer|quality
  phase TEXT NOT NULL,
  attempt INTEGER NOT NULL DEFAULT 1,
  provider_config_name TEXT,
  model TEXT,
  input_prompt TEXT,
  output_summary TEXT,
  tool_history TEXT,                           -- JSON: tool calls/results 摘要
  token_usage TEXT,                            -- JSON: { promptTokens, completionTokens, totalTokens }
  latency_ms INTEGER,
  status TEXT NOT NULL DEFAULT 'RUNNING',      -- RUNNING|COMPLETED|FAILED
  error_message TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS structured_gen_agent_configs (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  agent_name TEXT NOT NULL,
  provider_config_name TEXT NOT NULL,
  model TEXT,
  reasoning_effort TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(project_id, agent_name)
);

CREATE TABLE IF NOT EXISTS structured_gen_events (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES structured_gen_runs(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  type TEXT NOT NULL,
  payload TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(run_id, seq)
);

CREATE TABLE IF NOT EXISTS structured_gen_artifacts (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES structured_gen_runs(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,                          -- element_index|conditions|draft_cases|review|final_cases
  version INTEGER NOT NULL,
  data TEXT NOT NULL,
  created_by TEXT NOT NULL DEFAULT 'system',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(run_id, kind, version)
);
```

（以上为逻辑 DDL，实施时按仓库 migration 约定写成 TS 函数执行，含必要索引：`structured_gen_runs(project_id, created_at)`、`structured_gen_events(run_id, seq)`、`structured_gen_artifacts(run_id, kind, version)`。）

### 4.10 API 设计（basePath `/api/structured-test-gen`）

| Method | Path | 请求 | 响应 |
|---|---|---|---|
| POST | `/:projectId/runs` | `{ requirementId, startUrl, scope, coverageScenes?, expectedResults?, testDataPreconditions?, notIncluded?, notes?, pages: [{pageName, html}], agentOverrides?: { analyst?, designer?, quality? } }` | `201 { runId }`；400 zod 错误 |
| GET | `/:projectId/runs?limit=&offset=` | — | `{ items, total }`（历史摘要） |
| GET | `/runs/:runId` | — | run 详情（状态、phase、brief 摘要、resolvedConfig、counts、currentReviewVersion、cases 状态摘要、savedSuiteId、error） |
| GET | `/runs/:runId/events?afterSeq=` | — | `{ events: [{seq,type,payload,createdAt}], lastSeq }` |
| GET | `/runs/:runId/stream?afterSeq=` | SSE | `event: <type>` / `data: {seq,type,payload,createdAt}` / `id: <seq>` |
| PUT | `/runs/:runId/review` | `{ baseVersion, suiteName, cases }` | `{ version, cases, warnings, counts }`；409 `VERSION_CONFLICT` |
| POST | `/runs/:runId/confirm` | `{ baseVersion }` | `{ suiteId, caseCount, stepCount, elementCount }`；409 `NO_READY_CASES` / `VERSION_CONFLICT` / 404 |
| POST | `/runs/:runId/abort` | — | `{ status: 'ABORTED' }` |
| GET | `/:projectId/agent-configs` | — | `{ agents: { analyst: {...}, designer: {...}, quality: {...} } }`（含项目默认 + 生效解析值） |
| PUT | `/:projectId/agent-configs/:agentName` | `{ providerConfigName, model?, reasoningEffort? }` | 更新后的项目默认 |

- 错误格式沿用现有 API 风格：HTTP 状态码 + `{ error, code?, field? }`（具体以现有 error handler 为准）。
- 路由注册顺序注意 `/:projectId/runs` 与 `/runs/:runId` 不冲突（不同路径段前缀）。

### 4.11 前端设计

- **StructuredTestGenPage**：顶部 tab `新建生成 / 生成历史 / Agent 配置`；项目切换时以 `currentProjectId` 为作用域。
- **NewRunPanel**：
  - 参考需求下拉（`useRequirements` 取项目 requirements；选中后只读展示标题/描述/AC）；
  - 8 字段表单（覆盖场景多选 chips；`全部` 互斥；必填标记；字符计数/上限）；
  - HTML 页面卡片列表：每页 `pageName` 输入 + HTML textarea + 「上传 .html/.htm」按钮 + 删除页；支持「添加页面」；自动从 `<title>` 预填 pageName；
  - Agent 覆盖区（可折叠）：显示项目默认值，可为本次 run 临时选择每个 agent 的 providerConfigName/model（或留空用默认）；
  - 提交「开始生成」→ `POST runs` → 进入进度视图（RunProgress）。
- **RunProgress**：订阅 SSE（断线重连带 `afterSeq`；失败回退 2s 轮询 `GET run`）；时间线展示阶段（准备元素 → 需求分析 → 设计用例 → 质量审查 → 待审核），显示各 agent 起止、tool 调用计数、token 用量；`WAITING_REVIEW` → 自动切到 ReviewPanel。
- **ReviewPanel**：
  - 套件名输入（默认 `[结构化] <需求摘要>`，可改）；
  - 摘要条（用例/步骤/断言/元素/待处理问题数）；
  - 元素表（pageName / name / tag / selectorType / value / existing|new / warnings）只读；
  - 用例卡片：状态徽标（ready / needs_review / rejected）、标题/描述可编辑、Quality 结论与 issues 列表；步骤表可编辑（action 下拉 35 关键字、target 下拉本 run 元素索引、data、description、断言字段）、新增/删除步骤、用例删除；「保存修改」调 `PUT review`（带 baseVersion，409 时提示刷新/合入）；
  - 「确认保存」调 `POST confirm { baseVersion }`（存在 needs_review/rejected 未处理时提示会跳过非 ready 或用禁用按钮+说明；若 0 ready → 提示处理）；成功后展示 `{ suiteId, 统计 }` + 「在 Test Designer 打开并跳转至新套件」（并 invalidate suites 查询）。
- **HistoryPanel**：表格（时间、参考需求/范围摘要、状态、阶段、用例数、套件名）；点击查看详情：WAITING_REVIEW 可打开 ReviewPanel；SAVED 显示跳转按钮；FAILED 展示错误与事件摘要。
- **AgentConfigPanel**：三行（analyst/designer/quality），每行 provider 配置下拉（来自项目 provider configs API）+ model 输入/下拉 + reasoningEffort；保存调 PUT；显示当前生效默认；说明「生成前可临时覆盖」。
- **API 客户端**（`client/shared/services/api.ts`）：`structuredTestGen.start(projectId, payload)`、`list(projectId, q)`、`get(runId)`、`events(runId, afterSeq)`、`review(runId, payload)`、`confirm(runId, payload)`、`abort(runId)`、`agentConfigs(projectId)`、`saveAgentConfig(projectId, agentName, payload)`；SSE 用 `EventSource` URL `/api/structured-test-gen/runs/:runId/stream?afterSeq=`。
- 现有样式：Tailwind + slate 风格，与 `AiTestGenPage` 视觉一致；不引入新 UI 库。

### 4.12 Prompt 设计要点

- 每个 agent 的 system prompt：
  - 角色与目标；强制工具协议（必须通过工具产出，一次一条，禁止在正文输出 JSON/用例列表）；不得编造 ref；遇到工具错误按返回的 `field/message` 修正该条；
  - 动作词表（35 个关键字）与断言枚举（`AssertionSource` / `AssertionOperator`）及必填规则摘要；target 必须是 `element_query` 返回的 `ref`；
  - `startUrl` 仅用于登录入口 `goto`；
  - 用例数量/覆盖由 agent 依据 ISTQB（analyst 先 `istqb_guide`）与 `history_cases` 自主推断；
  - 工具与预算清单。
- user message：按 FR-6.3 上下文隔离组装；Brief 字段带标签；不注入完整 HTML。
- 预算常量集中定义（`constants.ts`）：`MAX_TOOL_ROUNDS = { analyst: 30, designer: 120, quality: 30 }`、`RUN_TOKEN_BUDGET = 500_000`、`LLM_CALL_TIMEOUT_MS`、`AGENT_TIMEOUT_MS`、`MAX_PAGES = 10`、`MAX_HTML_CHARS = 500_000`。

### 4.13 与旧模块 / 共享资产的复用边界

| 复用 | 方式 |
|---|---|
| `server/modules/ai-test-gen/infra/provider.ts` | 直接复用 provider 创建/配置解密/聊天接口（只读导入，不改旧文件）；每个 agent 独立实例 |
| ISTQB 知识库 | 复用 `server/modules/ai-test-gen/graph/skills/knowledge/` 7 篇 md（只读） |
| `server/modules/ai-test-gen/graph/checkpointer.ts` | 采用同类 `SqliteSaver(db)` 做法（独立实现/独立线程前缀） |
| `sse-gateway.ts` | 复用其模式（或直接实例化独立 `SSEGateway`）；本模块事件先落库再广播 |
| `shared/contracts/index.ts`、`shared/recording/nl-intent.ts` | 复用 `TestSuite/TestCase/TestStep/StepAssertion` 类型与 `GENERATABLE_EXECUTION_KEYWORDS`、`AssertionSource/Operator` |
| `suites/repository.ts`、`migrations`、`registerRoutes.ts` | 落库形状对齐 `saveSuite`；新增 migration 015；注册模块 |
| **不复用** | 旧 `callLLMWithStructuredOutput`（Mode A/B + Phase 2 抽取）、旧 `graph/state.ts`、旧 `graph/nodes/*`、旧 output profiles、旧 `test_gen_*` 表、`natural_language_test_cases`（不读不写） |

### 4.14 失败处理与恢复

- 节点异常 / 工具预算耗尽 / 超时 → 写 `agent_logs.status='FAILED'` + `run_failed` 事件 + run `FAILED`（保留已产生 artifacts 供查看）。
- abort → 取消 AbortSignal → run `ABORTED`；后续不再接受 review/confirm。
- 服务启动 `recoverStructuredRuns()`：`QUEUED`/`RUNNING` → `FAILED (code: INTERRUPTED)`；`WAITING_REVIEW` 保持。
- confirm 落库失败：事务回滚、run 仍 `WAITING_REVIEW`，返回 500 带错误；用户可重试 confirm；不产生半成品 page/element/suite。

### 4.15 测试计划

| 层级 | 用例 |
|---|---|
| 纯函数单测 | `html-parser`（元素提取、hidden 排除、片段/完整页面、title 提取）；`selector`（锚点优先级表、多匹配降级、元素命名优先级）；`validator`（35 动作关键字、target 必需/存在/disabled、断言枚举/必填、**非法步骤按用例粒度标 needs_review 不静默删步骤**、断言 source/operator 合法性）；`assembler`（步骤排序、断言组装、coverageGaps） |
| 工具单测 | 8 个工具 zod 校验与错误形状（`{ok:false, field, message}`）；`add_step` 幂等覆盖；`add_review` 幂等；越权工具拒绝；`element_query` 过滤 disabled 与上限；`history_cases`/`istqb_guide` 有界截断 |
| Agent 循环测试 | mock AIProvider 脚本化 tool calls：正常完成；工具参数非法后修正；超过 MAX_ROUNDS/预算 → FAILED；无 finalize 也能结束；最终文本含大 JSON 时**不被解析** |
| repository/事务测试 | confirm 落库：page 复用/新建、element 去重 `(page_id, value)`、`case_steps.target` = element id、assertions JSON 合法、失败回滚无残留；重复 confirm 幂等 |
| API/集成测试 | mock LLM fixture：POST run → SSE/事件序列（含 seq 断线重放）→ WAITING_REVIEW → PUT review（版本冲突 409）→ confirm → run SAVED + DB 校验；abort；启动恢复 |
| 前端测试 | 表单校验/HTML 上传预填 title；进度时间线；review 编辑/删除步骤后重新校验与 baseVersion 冲突；确认保存跳转 |
| 端到端验收 | owner 样例（HTML + 参考需求 + 模板）：生成 → review → 保存 → Test Designer 打开 → 执行引擎回放通过 |

### 4.16 里程碑（review 通过后 `@写代码` 实施，`@审代码` 评审）

| 阶段 | 内容 | 完成标准 |
|---|---|---|
| M1 | migration 015 + schema + html-parser/selector + 单测 | 单测覆盖锚点优先/多匹配降级/元素匹配/去重 |
| M2 | validator + assembler + tool-agent + 8 个 tool + prompts + 单测（mock LLM） | 工具协议/错误形状/预算/非法步骤按用例拒绝单测全绿 |
| M3 | LangGraph 图（preparation/analyst/designer/quality/review_gate/save）+ events/artifacts/repository + controller/router/registerRoutes | API + 事务 + SSE + 恢复集成测试全绿 |
| M4 | 前端 api client + 页面 6 组件 + 导航/路由/跳转 Test Designer + 组件测试 | `vite build` 通过；页面流转可用 |
| M5 | 端到端联调（owner 样例）+ 文档收尾（06/07/08 校验与实际一致）+ 回归旧模块 | 验收标准 §1.3 全部满足 |

### 4.17 决策记录（已确认）

- 独立导航菜单项「结构化生成」、独立 API `/api/structured-test-gen`、不写 `natural_language_test_cases`。
- 输入：从已有 Requirements 选参考需求 + 8 字段模板 + 多页面 HTML（粘贴/上传 `.html/.htm`，支持片段）；URL 仅登录 URL。
- 3 agent：Analyst → Designer → Quality；每个 agent 独立 provider/model（项目级默认 + 每次生成前临时覆盖）。
- 确定性工作全部做成 tool，agent 调用、返回结构化结果；元素处理：先读 Object Repository → 已有引用 → 没有新增 → 去重。
- AI 依 ISTQB 知识库 + 历史用例自主推断用例数量/覆盖；异步 runId + SSE/轮询；HITL 生成→review（可编辑/删除用例或步骤）→确认保存。
- 保存：事务写 `suites/suite_cases/case_steps + project_pages/project_elements`；套件默认名 `[结构化] <需求摘要>` 可改；保存后可在 Test Designer 打开。
- 保留生成历史；浏览器采集二期；NL 副产物本期不写。
- 多 agent 实现选型：**A 复用 LangGraph StateGraph**（仓库已有 `@langchain/langgraph ^1.3.0`、`@langchain/langgraph-checkpoint-sqlite ^1.0.1`，旧模块已跑通 interrupt/resume）；新模块独立 graph/state/thread。
- 行业最佳实践对齐：确定性 workflow、共享类型化状态看板、只追加事件流落库、artifact 版本化、HITL interrupt/resume、per-agent provider/model、tool allowlist + zod、预算与可观测。
- 审代码意见已采纳：非法步骤按用例标 `needs_review` 不静默删；锚点优先级统一 `data-testid > role+name > 语义文本 > CSS` 且多匹配降级/禁用；`target` 仅一种落库格式（`project_elements.id`）；review 版本化取代 previewToken（无重复 LLM 调用）；HTML 输入转义/长度上限；LLM/tool 在事务外、仅 confirm 单事务。
- 工具输出约定：扁平化、单层字段、`add_*` 命名（`add_condition` / `add_case` / `add_step` / `add_review`）、一次一条、只走工具输出不解析最终文本、无大 JSON；8 工具最小集（见 §6.2）。
