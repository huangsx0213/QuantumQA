# 08 · 统一测试标准 —— 执行关键字与断言契约

> 状态：定稿（随 [07-structured-test-gen-requirements-and-design.md](07-structured-test-gen-requirements-and-design.md) 对齐更新）。
> 关系：[06-nl-test-gen-requirements-and-design.md](06-nl-test-gen-requirements-and-design.md)（旧 NL Test Gen）、[07-structured-test-gen-requirements-and-design.md](07-structured-test-gen-requirements-and-design.md)（新结构化生成）。
> 域词汇表：[CONTEXT.md](../CONTEXT.md)
> 本文档重写旧版 `08-unified-test-standard.md`；旧版“需求→NL→录制→落盘”的单一路线表述与两条独立生成链路冲突，已作废。

---

## 1. 目标：一条可执行链路，一份执行契约

QuantumQA 的生成能力分为两条**互相独立**的链路：只有新结构化链路直接产出可执行契约；旧 NL 链路的产出仅作业务参考，不再有下游自动转换。

| 链路 | 入口 | 产物 | 落盘动作 |
|---|---|---|---|
| 旧 NL 链路（不变，仅业务参考） | AI Test Gen（`/api/test-gen`） | `NlTestCase`（自然语言业务用例，人工 review/APPROVE） | 写入 `natural_language_test_cases`；**仅作业务参考/历史业务用例**，不进执行引擎、不做下游自动转换，不要求原子性/强制格式 |
| 新结构化链路 | 结构化生成（`/api/structured-test-gen`） | 直接产出 `TestSuite → TestCase → TestStep`（无 NL 中间层） | `case_steps.action` = **执行关键字**；`case_steps.target` = `project_elements.id`；`case_steps.assertions` = `StepAssertion[]` |

**核心原则**：

1. **执行面是唯一基准**：以 Test Design 执行面的**全量 42 个执行关键字**为准（StepList 动作下拉 = 执行引擎 switch = 本文档词表）。
2. **新结构化链路直出执行关键字（35 个）**，跳过 NL 动词层；旧 NL 模块代码内部的 `ActionVerb` 层（20 个）仅作为既有实现的历史兼容保留，不再作为下游设计的一部分。
3. **确定性优先**：词表常量、映射表、执行引擎 switch 三处以单测锁死（`shared/recording/__tests__/nl-intent.test.ts`）；新增关键字必须三处同改。
4. **AI 不生成代码**：`highlight`（调试辅助）、`evaluate`（原生 JS 注入）AI 不生成；`runModule`、`api*` 为预留项，生成端暂拒。

---

## 2. 执行关键字契约（`shared/recording/nl-intent.ts`）

### 2.1 全量 42 个 = 可生成 35 + 预留 5 + 排除 2

**可生成（`GENERATABLE_EXECUTION_KEYWORDS`，35 个）**：

```
goto, click, dblclick, rightClick, fill, clear, hover,
scrollIntoView, selectOption, check, uncheck, toggle, dragTo,
setInputFiles, press,
assertVisible, assertInvisible, assertNotExist, assertAttribute,
assertText, assertValue, assertUrl, assertTitle,
assertDisabled, assertEnabled, assertChecked, assertUnchecked,
switchToWindow, switchToFrame, acceptDialog, dismissDialog,
waitForTimeout, waitForVisible, waitForHidden, extractVar
```

**预留（`RESERVED_EXECUTION_KEYWORDS`，5 个，生成端暂拒，人工可用）**：

```
runModule, apiGet, apiPost, apiPut, apiDelete
```

**排除（`EXCLUDED_EXECUTION_KEYWORDS`，2 个，AI 不生成，人工可用）**：

| 关键字 | 排除理由 |
|---|---|
| `highlight` | 调试辅助，无测试语义 |
| `evaluate` | 原生 JS 注入——安全边界，AI 不生成代码 |

### 2.2 步骤与断言形状（`shared/contracts/index.ts`）

```ts
interface TestStep {
  id: string;
  action: string;              // 执行关键字（35 个之一）
  target?: string;             // 新结构化链路：project_elements.id（元素引用）
  data?: string;
  description?: string;
  assertions?: StepAssertion[];
  waitForNetwork?: NetworkWaitConfig;
  metadata?: Record<string, unknown>;
  // ... 其他字段见 shared/contracts
}

interface StepAssertion {
  id: string;
  source: AssertionSource;
  expression?: string;
  operator: AssertionOperator;
  expectedValue?: string;
  flags?: string;
  message?: string;
  continueOnFailure?: boolean;
}
```

- `AssertionSource`：`API_BODY_JSON` / `API_BODY_XML` / `API_BODY_REGEX` / `API_STATUS` / `API_HEADER` / `API_DURATION` / `UI_TEXT` / `UI_VALUE` / `UI_ATTRIBUTE` / `UI_PAGE_URL` / `UI_PAGE_TITLE` / `UI_ELEMENT_COUNT` / `UI_ELEMENT_VISIBLE` / `UI_ELEMENT_ENABLED` / `UI_ELEMENT_CHECKED`。
- `AssertionOperator`：`EQUALS` / `CONTAINS` / `NOT_EQUALS` / `NOT_CONTAINS` / `EXISTS` / `NOT_EXISTS` / `MATCHES_REGEX` / `GREATER_THAN` / `LESS_THAN` / `GREATER_THAN_OR_EQUAL` / `LESS_THAN_OR_EQUAL` / `IS_TYPE` / `HAS_LENGTH` / `CONTAINS_KEY` / `MATCHES_JSON_SCHEMA` / `LESS_THAN_DURATION` / `GREATER_THAN_DURATION`。
- 断言合法性（新结构化链路 Validator 与旧质量门共用口径）：
  - `source` / `operator` 必须在枚举内；
  - `expectedValue` 除 `EXISTS` / `NOT_EXISTS` 外必填；
  - `assertAttribute`（`UI_ATTRIBUTE`）类断言 `expression` 必填（属性名）；
  - `MATCHES_REGEX` 类必须可编译的正则字符串。

### 2.3 响应式元素定位契约（`ui-executor.ts`）

- `case_steps.target` 解析顺序：
  1. `project_elements.id`（或 `name` / `PageName.ElementName`）→ 使用该元素的 `selector_type` + `value`（+ `locators[]` 候选）定位；
  2. 未命中元素仓库时，回退把 `target` 当 CSS 选择器。
- **新结构化链路统一用第 1 种**：`case_steps.target = project_elements.id`，不写裸选择器。
- `project_elements.selector_type` 取值（与 Object Repository UI 和 `ui-executor.createLocator` 对齐）：
  `getByTestId`、`getByRole`、`getByText`、`getByLabel`、`getByPlaceholder`、`getByAltText`、`getByTitle`、`CSS`、`XPath`。
- `getByRole` 的 `value` 格式：`role[name="可访问名"]` 或 `role, {name: '可访问名', exact: true}`。
- `getByTestId` 的 `value`：`data-testid` 属性原值（不带选择器语法）。
- `getByText` 的 `value`：可见文本（要求页面内唯一）。

---

## 3. 两条链路各自的消费方式

### 3.1 新结构化生成（`/api/structured-test-gen`，见文档 07）

- Designer 的 `add_step.action` 只能取 35 个 `GENERATABLE_EXECUTION_KEYWORDS`；**不生成** `RESERVED` / `EXCLUDED` 项。
- `add_step.target` 只能是本 run 元素索引的 `elementRef`；Validator 校验存在且未 disabled；确认保存时解析为 `project_elements.id` 写入 `case_steps.target`。
- 断言字段扁平化：`assertSource` / `assertOperator` / `assertExpected` / `assertExpression` / `assertMessage`（`add_step` 入参），落库组装为 `StepAssertion`。
- 元素锚点优先级（adapter 层，见 07 §FR-4）：`data-testid > role+name > 语义文本（唯一） > CSS`；语义文本多匹配时禁用并降级。
- 用例/步骤/断言的全部确定性校验由服务端 Validator 完成（动作词表、target、断言枚举、必填规则）；非法步骤不静默删除，按用例粒度标 `needs_review`。

### 3.2 旧 NL 链路（`/api/test-gen`，见文档 06，仅历史兼容）

旧 NL 生成端在代码层面仍使用 20 个可生成 `ActionVerb`，历史上经 `VERB_TO_EXECUTION` 查表映射到执行关键字；期望经 `EXPECTATION_MAPPING` 映射到断言 `source` / `verify` 动作（以下映射表仅记录既有实现，**不再作为下游转换链路的设计依据**）：

| ActionVerb（旧 NL 层，20） | 执行关键字 |
|---|---|
| `navigate` | `goto` |
| `fill` | `fill` |
| `clear` | `clear` |
| `select` | `selectOption` |
| `press` | `press` |
| `click` | `click` |
| `doubleClick` | `dblclick` |
| `rightClick` | `rightClick` |
| `hover` | `hover` |
| `drag` | `dragTo` |
| `toggle` | `toggle` |
| `check` / `uncheck` | `check` / `uncheck` |
| `upload` | `setInputFiles` |
| `scroll` | `scrollIntoView` |
| `switchTo` | `switchToWindow` / `switchToFrame` |
| `dialog` | `acceptDialog` / `dismissDialog` |
| `waitFor` | `waitForVisible` / `waitForHidden` / `waitForTimeout` |
| `verify` | `assertVisible` / `assertInvisible` / `assertNotExist` / `assertAttribute` / `assertText` / `assertValue` / `assertUrl` / `assertTitle` / `assertEnabled` / `assertDisabled` / `assertChecked` / `assertUnchecked` |
| `extract` | `extractVar` |
| `api`（预留） | `apiGet` / `apiPost` / `apiPut` / `apiDelete` |
| `runModule`（预留） | `runModule` |

旧 NL 步骤的 `NlStepIntent`（`targetHint` / `data` / `expectation.kind`；动作类型由 `action` 首词解析）与 `ExpectationKind → source / verify` 映射保留在 `shared/recording/nl-intent.ts`，仅为旧 AI Test Gen 既有实现与旧模块自身校验/历史兼容使用。旧 NL 用例人工 review/APPROVE 后**仅作业务参考/业务用例**，不要求原子性/强制格式，也**没有**到可执行用例的自动转换链路；**新结构化生成不依赖该层**（直接产出执行关键字 + `StepAssertion`）。

> 旧版 `07-nl-to-suite-conversion-pipeline.md` 已删除；「NL 用例 → Recorder/旧编译确认管线 → Draft Suite」下游链路已取消，不在需求与设计范围内（相关旧 Recorder/编译代码保留，不在本标准范围，不作为消费方）。

---

## 4. 一致性铁律与测试

- **三处同改**：词表常量（`shared/recording/nl-intent.ts`）、映射表（同文件 `VERB_TO_EXECUTION` / `EXPECTATION_MAPPING`）、执行引擎 switch（`server/modules/execution/ui-executor.ts`）必须一致；由 `shared/recording/__tests__/nl-intent.test.ts` 锁定。
- **完备性基准**：StepList 动作下拉 42 项；`GENERATABLE_EXECUTION_KEYWORDS` 必须为 35 项，`RESERVED` 5 项、`EXCLUDED` 2 项均有理由。
- **新结构化生成额外单测**：`GENERATABLE_EXECUTION_KEYWORDS` 作为 `add_step` 的 zod enum 来源，测试拒绝 `RESERVED`/`EXCLUDED`；`AssertionSource`/`AssertionOperator` 枚举与 `StepAssertion` 一致。
- **元素选择器契约**：`selector.ts` 单测锁定锚点优先级和 `getByRole` / `getByTestId` value 格式，`ui-executor.createLocator` 能消费。

---

## 5. 显式排除项

- `highlight`、`evaluate`：AI 永不生成（人工在 Test Builder 可用）。
- `api*` 与 `runModule`：当前阶段为预留项，新结构化生成与旧 NL 生成均拒绝；未来解锁需先安全评审并三处同改。
- `transient` 期望类：不可断言，生成期即拒绝（旧 NL 层）；新结构化生成不提供该类别。
