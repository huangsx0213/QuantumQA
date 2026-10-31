# QuantumQA 架构重构基线与风险清单 (Baseline & Risk Inventory)

日期：2026-11-01  
基准 Git 提交：`6eee8d693ab57be767fcc50101f2b1b482284c19`  
关联分支：`feat/source-aware-ui-api-refactor`  
架构规范：[docs/superpowers/specs/2026-10-30-quantumqa-source-aware-ui-api-blueprint.md](../superpowers/specs/2026-10-30-quantumqa-source-aware-ui-api-blueprint.md)  
重构实施计划：[docs/superpowers/plans/2026-10-30-quantumqa-source-aware-ui-api-refactor.md](../superpowers/plans/2026-10-30-quantumqa-source-aware-ui-api-refactor.md)

---

## 1. 当前环境与依赖基线

| 组件 | 版本声明 | 备注 |
|---|---|---|
| Node.js 运行时 | `>=20.19.0` (package.json engines) | 蓝图推荐目标：Node 24 LTS 补丁版本（待部署阶段验证，不提前升级） |
| TypeScript | `~5.8.2` (devDependencies) | V2 契约与编译器采用独立 `tsconfig.testing.json` strict 验证 |
| Playwright | `1.58.2` | 仅作者期与受限执行使用，V2 独立 runtime 不带入不必要依赖 |
| Better-SQLite3 | `^12.8.0` | WAL 模式，现有迁移 000~014，V2 拟定迁移从 015 起追加 |
| Stagehand / OpenAI | `^3.5.0` / `^6.44.0` | **仅作者平面允许**；V2 执行器（Runtime）零 LLM 依赖 |
| LangGraph | `^1.3.0` | 仅作者平面多阶段提案；运行时与任务恢复不以内存 Graph 为主权威 |

---

## 2. 现有数据库迁移清单 (000–014)

根据 `server/migrations/index.ts`：
1. `000_initial_schema`
2. `001_add_test_level_to_nl_cases`
3. `002_requirements_human_id_and_flow_type`
4. `003_remove_feature_level`
5. `004_requirements_test_scenario`
6. `005_drop_priority_and_tags_and_in_progress`
7. `006_drop_metadata_and_test_scenario`
8. `007_add_is_flow_and_related_requirements`
9. `008_migrate_business_flows_to_requirements`
10. `009_drop_human_id_dependencies_type`
11. `010_add_test_gen_html_knowledge`
12. `011_add_recorder_execution_mode`
13. `012_add_step_log_details`
14. `013_add_prd_documents_and_versioning`
15. `014_add_prd_document_version_items`

*V2 迁移计划：*
- `015_testing_snapshots_and_revisions`（Task 3）
- `016_testing_profiles_and_run_reports`（Task 7）
- `017_testing_jobs_and_leases`（Task 8）
- `018_testing_artifacts_and_legacy_imports`（Task 13）

---

## 3. 支持动作与兼容清单 (Legacy Inventory)

基于 `shared/testing/legacy-inventory.ts` 统计与分类：

### 3.1 UI 动作与内置断言
- **交互动作：** `click`, `dblclick`, `hover`, `fill`, `type`, `press`, `check`, `uncheck`, `selectOption`, `scroll`, `navigate`, `goto`, `refresh`, `goBack`, `goForward`, `close`, `upload`, `dragAndDrop`
- **内置断言动作：** `assertVisible`, `assertHidden`, `assertInvisible`, `assertAttribute`, `assertEnabled`, `assertDisabled`, `assertChecked`, `assertUnchecked`, `assertText`, `assertValue`, `assertUrl`, `assertTitle`

### 3.2 等待与结构动作
- **等待动作：** `waitForTimeout`, `waitForSelector`, `waitForNavigation`, `waitForLoadState`
- **模块编排：** `runModule`（递归深度限制 20）

### 3.3 API 动作
- 统一前缀 `api*`（例如 `apiRequest`, `apiGet`, `apiPost`, `apiPut`, `apiDelete`）

### 3.4 未知动作与旧数据保护原则
- 所有未识别的 legacy action 标记为 `isSupported = false`，保留原始 `originalStep`, `expected`, `metadata`，禁止静默删除或吞噬。

---

## 4. 模型调用入口清单 (Model Entry Points)

需严格限定在“作者平面（Authoring Plane）”，严禁进入“运行平面（Runtime Plane）”：
1. `server/modules/ai-test-gen/infra/provider.ts`（生成/提取提案）
2. `server/modules/ai-driven-recorder/ai-recording-session.ts`（录制阶段探索与操作）
3. `server/modules/ai-driven-recorder/confirmation.ts`（录制确认）
4. `agent/recorder/ai-recording-session.ts`（Agent 端录制）

---

## 5. 部署未知项与风险门禁 (Deployment Gates & Unknowns)

1. **AUT 隔离与权限：** 当前未获授权运行外部生产 AUT 或调用真实收费模型，所有开发验证使用受控本地 fake / memory fixture。
2. **Node 24 LTS 部署验证：** 暂不变更 `package.json` 中的 `node >=20.19.0`，Node 24 LTS 适配作为后续部署门禁。
3. **Playwright 浏览器环境：** 需确保 CI/本地具备无头浏览器环境，在未安装浏览器的环境中应报错阻塞而非假绿。

---

## 6. 基线 Lint 检查记录 (Pre-existing Lint Status)

运行 `npm run lint` (`tsc --noEmit`) 记录的既有代码错误（非重构产生，不静默修改）：
- `client/features/ai-test-gen/TestGenConfigPanel.tsx(339,81): error TS2339: Property 'selectedProviderName' does not exist on type 'SavedConfig'.`
- `client/features/ai-test-gen/TestGenConfigPanel.tsx(404,46): error TS2353: Object literal may only specify known properties, and 'selectedProviderName' does not exist in type 'SavedConfig'.`

