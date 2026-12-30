# CONTEXT.md — QuantumQA 领域词汇表

架构讨论（Module / Interface / Seam / Depth 等）用语见 LANGUAGE.md；本文只定义**领域概念**。
AI 驱动录制和 NL → 生产级结构化用例转化管线已移除；下文历史术语仅用于解释存量数据，不表示这些功能仍可用。

## 用例与录制

- **NL 用例 (NL Case)** — 自然语言测试用例（`NlTestCase`）：步骤（action + expected）+ preconditions/testData。人工 review/APPROVE 后**仅作业务参考/历史业务用例**，不再作为自动录制或结构化转换管线输入。
- **NL 步骤边界 (NL Step Boundary，历史)** — 旧录制流中一条 NL 步骤对应的 payload 区间。
- **录制步骤 (Recorder Step)** — 录制器捕获的单条动作 payload（`RecorderStepPayload`），含 locator 与 locatorCandidates。
- **Draft Suite（历史）** — 旧录制管线精炼后、落库前的 `TestSuite`。
- **期望结果 (Expected)** — NL 步骤的 `expected` 字段原文。断言提议必须能溯源到它。

## ★ 转化管线（NL → 生产级结构化用例）— 已废弃（2026-12）

> 该下游链路已移除：NL 用例仅作业务参考，不再建设自动录制转换。以下术语仅用于理解历史记录；结构化生成是尚待实施的替代方向，见 docs/07。

五阶段：**Record → Ground → Compile → Confirm → Emit**。
核心原则（历史）：LLM 只在作者期当编译器，产物是确定性用例；运行期零 AI。

- **证据包 (Evidence Pack)** — 步骤边界处采集的结构化页面状态：URL/title/aria snapshot 摘录、被操作元素的 post-action 状态及其 locators、该期间的 XHR/Fetch 记录。编译的唯一事实来源。
- **规则断言 (Rule Assertion)** — 由录制事实确定性推导的断言提议（fill→UI_VALUE 实际输入值；goto→UI_PAGE_URL；捕获的网络→waitForNetwork），零 LLM。
- **断言提议 (Assertion Proposal)** — 待验证的断言候选：`{source, operator, expectedValue, targetRef?, confidence?, rationale}`。targetRef 是显式元素依托；无依托的页面级 source 除外。
- **编译门 (Compile Gate)** — 提议落库前的纯代码校验：枚举合法 ∧ targetRef 在当前页唯一解析 ∧ source/operator 与元素类型相容 ∧ confidence 达标。任一不过即降级，不硬塞。
- **确认运行 (Confirmation Run)** — Draft Suite 的无头回放（≤2 次），复用 ui-executor 引擎以 `soft` 策略逐条评估 AI 提议。两次 PASS → 确认；其余见判定矩阵。纯规则断言的 case 跳过此阶段。
- **来源三态 (Provenance)** — 断言最终来源标签：`rule` / `ai-confirmed` / `needs-review`。
- **审核队列项 (reviewAssertions)** — 未通过确认的提议，写入 `step.metadata.reviewAssertions`（不可执行），附证据（各次运行的 actual 值），供 Test Designer 人审。同时记入步骤日志。

## 断言模型（既有）

- **StepAssertion** — 可执行断言：source/operator/expectedValue(/expression)。UI 类 source 的实际值由步骤 target 解析的元素读取（`buildUiAssertionContext`）。
- **waitForNetwork** — API 层断言：回放时 `page.waitForResponse(urlPattern, method)` 校验状态码。

## 共享执行核心

- **execution-core** — 断言求值纯逻辑（`evaluateAssertions`、上下文构建），位于 shared/，供执行引擎复用。

## ★ 统一测试标准（2026-08 设计决议，docs/08，2026-12 修订）

新「结构化生成」链路直接产出可执行用例（执行关键字 + `StepAssertion`），与 Test Design 执行面共享同一份词表；旧 NL 用例仅作业务参考，其历史 `ActionVerb` 词表只为旧模块代码兼容保留。词表以 Test Design 执行面全量 42 关键字为完备性基准（✅生成可用 35 ｜ 🔶预留 5：api×4+runModule ｜ ⛔排除 2：highlight/evaluate）。

- **动作词表 (ActionVerb，旧 NL 历史兼容)** — 生成端动词封闭枚举（20 个可生成）：`navigate / fill / clear / select / press / click / doubleClick / rightClick / hover / drag / toggle / check / uncheck / upload / scroll / switchTo / dialog / waitFor / verify / extract` + 预留（`api / runModule`）。**动作类型即 `action` 文本首词**（机器 `parseActionVerb` 解析，无需单独字段），每个动词确定性映射到执行关键字（`dblclick / setInputFiles / switchToFrame / acceptDialog / extractVar …`）；`highlight / evaluate / getby*` 明确排除（附理由）。旧代码保留，但不再作为下游转换链路设计。
- **期望分类 (ExpectationKind，旧 NL 历史兼容)** — 期望的可断言性封闭分类：`url / title / text-visible / element-visible / element-hidden / value / element-state / attribute / network / api-body(预留) / transient(生成期即拒绝)`。每类有到断言 source 与 verify 落盘动作（`assertUrl / assertText / assertInvisible …`）的确定性映射。
- **步骤意图 (NlStepIntent，旧 NL 历史兼容)** — NL 步骤在自由文本（action/expected）之外携带的结构化字段：`{ targetHint?, data?, expectation? { kind, value, expression?, method?, urlPattern? } }`。动作类型不放这里——由 `action` 首词解析；`data`/`expectation` 是文本表达不了的机器信息。仅为旧 AI Test Gen 既有实现保留；新结构化生成不依赖该层。
- **三处一致性铁律** — 词表常量、映射表、执行引擎 switch 以单测锁死；新增关键字三处同改，映射完备性以 StepList 动作下拉为基准。
