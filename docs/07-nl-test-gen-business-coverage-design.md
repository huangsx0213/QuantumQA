# 07 · NL 测试生成：业务覆盖与 ISTQB 设计（从归档 transcript 恢复）

> **恢复来源与完整性说明（必须如实标注）**
>
> 本文档为从 Orca 归档 transcript `ctx_e137630d6506`（设计 worker，原分支 `vhuang1/nl-business-design`，工作区已被 Orca 自动释放）中**部分恢复**的设计文档。
>
> 原设计文档位于 `C:\Users\vhuang1\orca\workspaces\QuantumQA\nl-business-design\nl-business-coverage-design-worker.md`，已随该工作区一同被释放，无法完整回溯原文。本文档仅恢复 transcript 中可读取的核心章节（§0.5 最终决定摘要、§4 ISTQB 完整读取、§5 业务资料分批、§8 疑问生命周期、§9 治理不变量、§10 实施顺序与测试），并按 recoverable 原文逐条改写。**未能完整恢复原文的章节标注为“（原文缺失，以下为恢复摘要）”，不将摘要冒充原文。**
>
> 仅供本次实施与审查对照。

## 0.5 本轮（final 轮，第 2 次修订）最终决定摘要

> **最终决定，覆盖此前同主题的旧表述。**

| 决策 | 内容 |
|---|---|
| f1 疑问重开 | 原疑问关键内容发生实质变化（内容或范围）时必须重开为 `open` 重新人工审核——即使此前已 `answered`/`deferred`；仅措辞微调不重开；`reopenCount` ≤ 10 |
| f2 指导选择 | 不提供生成前手动指定必读指导的入口；`istqb_guide` 由 AI 按需求语义按需调用；不存在“owner 指定清单必须支持”的入口设计 |
| f3 完整读取 | 完整读取，过长分段读完并提出精简建议，不自动修改指导内容 |
| f4 质量检查 | 可提出新疑问，不得自行把旧疑问标记为已解决 |
| f5 业务资料 | 按需分批读取 |
| f6 权限风险 | 其他模块权限风险单独核查（不纳入本期）；本期核实并修复同项目历史引用（R1/R2） |
| t1 分页预算（D2 关闭） | `MAX_GUIDE_PAYLOAD_CHARS=12000`、`GUIDE_SEGMENT_CHARS=6000`、工具层上限 `ISTQB_GUIDE_TOOL_MAX_CHARS=24000`（位置 `graph/skills/skills.ts`、`graph/nodes/utils.ts:146-158`）；>12000 走分段/未送达，不被 6000 截半 |
| t2 幂等（D3 关闭） | `questionId` 稳定键 + `contentHash` 指纹 + `resumeId` 幂等；同内容重放无副作用 |
| t3 quality 提新疑问（D4 定案） | `emit_review.openQuestions` 新增项被接受为 `open`；旧 id 状态改写被拒绝/重置 |

---

## 4. 设计 B：ISTQB 选中即完整读取

### 4.1 现有实现的三处“总数”约束（必须全部解掉）

- 位置 `graph/skills/skills.ts`：`istqb_guide` 技能对选中指南的处理。
- 位置 `graph/nodes/utils.ts:146-158`：`truncateToolResult` 的 `MAX_TOOL_RESULT_CHARS=6000` 与 `UNTRUNCATED_TOOLS`。
- 位置 `graph/skills/skills.ts`：每次最多返回 3 篇详细指南（`MAX_GUIDES_PER_CALL=3`），缓存 `loadedGuideSets` Set。

### 4.2 新加载策略（选中的每篇完整读取；简介常驻；正文分批完整送达）

- `MAX_GUIDE_PAYLOAD_CHARS=12000`：单次传输预算。
- `GUIDE_SEGMENT_CHARS=6000`：分段大小。
- 工具层上限 `ISTQB_GUIDE_TOOL_MAX_CHARS=24000`（`utils.ts` 分支）。
- >12000 走分段/未送达，不被 6000 截半；未送达清单返回，必须在输出中明确提示。
- 可提精简建议，不得自动修改指导内容。

### 4.2a “完整读取”实施细则

- 选中的每篇原则上完整读取；内容过长分段读完；可提精简建议但不得自动修改指导内容。
- 无法完整读取（截断/失败）必须在输出中明确提示。

### 4.5 测试（a）

- `istqb-complete-read.test.ts`（新增）+ `skills.test.ts` 扩展 + `prompts.test.ts:34,39` 断言更新。
- 数值断言：`MAX_GUIDE_PAYLOAD_CHARS=12000`、`GUIDE_SEGMENT_CHARS=6000`、工具层上限 24000。

---

## 5. 业务资料按需分批读取

### 5.2a 分批游标与上限

- `requirement_detail_query` / `requirement_graph_query` / `flow_detail_query` / `previous_batch_cases_query` / `html_knowledge_query` 按需分批检索。
- 允许给现有无上限工具加入参上限与分页游标（不新增工具、不改工具名与既有失败语义）。
- `MAX_BATCH_REQUIREMENT_IDS=5`，`MAX_BATCH_HISTORY_ITEMS=20`。
- §6 “不改上限”承诺收窄为“不新增工具、不改工具名与既有失败语义”。

### 5.4 测试（b）

- `business-data-batching.test.ts`（新增）+ 既有 data 工具测试扩展。

---

## 8. 疑问生命周期与幂等

### 8.3 质量环节

- `emit_review.openQuestions` 可提新 `open` 疑问（`askedBy:'quality'`），不得改旧疑问状态。

### 8.4a 状态机与幂等键

状态：`open → deferred / answered / rejected / expired / auto_closed`，仅审核者动作迁移。

```
open ──► deferred      (审核者 kept：保留疑问继续，不暂停，但仍未解决)
open ──► answered      (审核者 answered：补充答案)
open ──► rejected      (审核者 rejected)
deferred ──► answered  (审核者再次审核时改变主意作答) ★仅审核者
deferred ──► rejected  ★仅审核者
answered ──► answered  (幂等重放)
deferred ──► deferred  (幂等重放，无副作用)
任何 open/deferred/answered/rejected ──► open  (★f1：服务端重判“实质变化”后 reopen，重新进入人工审核，见 §8.4c)
任何 open/deferred ──► expired  (所属对象被删除/被重写为不含该疑问的新对象)
任何 open/deferred ──► auto_closed (run 结束/被放弃)
```

- 禁止：`answered/rejected → deferred`（不许直接改成低优先级）；agent 不得将任意状态置为 `resolved` 类（只允许 `open` 的新增）；`expired/auto_closed` 之后该 id 永不再触发暂停（除非是全新 id）。
- `questionId + contentHash` 幂等；`reopenCount` ≤ 10。

### 8.4c 实质变化重开规则（f1）

- 服务端重判“实质变化”（contentHash 变了）→ 状态回 `open` 重新审核。
- 仅措辞微调不重开。
- 重开由服务端重判决定，agent 自己不能置 `open`/改状态。

### 8.7 测试（22 条）

- 测试 18–21：重开（f1）。
- 测试 22：quality 提新疑问。
- 合计 22 条疑问生命周期测试（§8.7）。

---

## 9. 治理不变量（9 条）

- 执行侧兜底：`openQuestions` 的 `critical` 判定、项目隔离校验、导出标记都在服务端确定性代码里做，不依赖模型遵守。

---

## 10. 实施顺序、测试、仍需决策、证据缺口

### 10.1 实施顺序（文档 → 分支 → PR → 审批 → 合并）

1. owner review 本文档 / 或直接进入实施——本轮 f 之后 §10.3 已无待决策项（D1–D5、D6 全部关闭；技术层自选项 t1/t2/t3 已定稿）。
2. 新分支（建议从 main 新建），分 commit：
   - (a) 隔离修复（§7.2 S1+S2+S3）+ `cross-project-isolation.test.ts` —— 独立可先合，风险最低、收益最高。（仅 R1/R2；R8/R9 不在此）
   - (b) ISTQB 完整读取 + 分页预算（§4，含 t1）+ `istqb-complete-read.test.ts` + `skills.test.ts` 扩 + prompt/rules 措辞 + `prompts.test.ts` 断言更新。
   - (c) 业务覆盖优先、读取顺序与业务资料分批（§3、§5）。
   - (d) 人工审核门 + 疑问生命周期（§8）：合约/emit/白名单/state/`questionLedger`/checkpoint 状态机/导出/前端 + `review-gate.test.ts`。
   - (e) 治理不变量（§9，9 条）+ `computePromptVersion()` v4→v5。
3. 本地验证：`npm run test`、`npm run build`、`npm run lint`（`tsc --noEmit`）。
4. 发 PR → 开发管理安排审代码审批 → owner 决定合并。不切换默认模型。

### 10.3 决策项（本轮 f 后：全部关闭，无待 owner 决策项）

D1–D6 均已关闭，t1/t2/t3 已定稿。

### 证据缺口

- 未跑 test/build/lint；ISTQB 打包/分段/截断路径未实测，Use Case 12,289 大于 12000 会走分段（可改 12400，数值可调）。
- §5.2a 批上限为技术层定稿建议值，工具返回形状未实测。
- contentHash 实质变化判定为人工规则，未用真实模型验证。
- questionLedger/状态机为静态设计，state.ts 容纳性未验。
- §7.1.1 N1–N6 为静态清点未逐一审计。

---

**文档结束。**