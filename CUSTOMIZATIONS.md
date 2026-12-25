# Customizations

## Fork 关系
- **本仓库**：`byfine/paseo-antigravity`
- **上游源仓库**：`robbin/paseo-antigravity`
- **当前已同步上游基线**：`02eedfb`（`v0.18.0+`，同步日期：`2026-12-25`）

## 当前保留的本地定制
- **`ae803d3`（主体已淘汰，仅保留 3 个额外 Windows 环境变量）** — `feat: support Windows agy.exe in shared catalog cache key`
  - **涉及文件**：
    - `server/catalog-cache-key.ts`
    - `tests/catalog-cache-key.test.ts`
    - `docs/catalog-discovery.md`
  - **定制内容**：上游 `v0.16.1` 已原生实现 `windowsAbsolute`、`catalogDigest(providerId, platform, launch)`、`createCatalogCacheKey(providerId, platform)` 及 `agy.cmd`/`agy.bat` 拒绝逻辑，不再导出 `computeCatalogCacheKey`；本地主体补丁已由上游替代/淘汰，仅在 `pathVariables` 中叠加保留 `APPDATA`、`LOCALAPPDATA`（及文档/测试覆盖 `APPDATA`、`LOCALAPPDATA`、`ANTIGRAVITY_APP_DATA_DIR`）共 3 个 Windows 环境变量的大小写无关完全限定路径校验。
- **`8cd0277`** — `fix: disable agy background auto-updater on Windows to prevent console window flash`
  - **涉及文件**：
    - `server/usage.ts`
    - `server/transport.ts`
  - **定制内容**：在 Windows 上为 `agy.exe` 子进程默认注入 `AGY_CLI_DISABLE_AUTO_UPDATE=true`（允许外部环境覆写），避免 `agy --bg-updater` 后台拉起 `agy --version` 时弹出可见控制台黑框。继续保留原因：上游未内置禁用后台自更新环境变量。

## 历史冲突合并说明
- **2026-12-25 同步 `02eedfb`（`v0.18.0+`）**：上游 23 笔提交（含引入后回退 `#13` ACP crash auto-recovery、`#31` `catalogRefresh: "on_demand"`、`#33` Swarm composer pill 仅在活跃 Swarm 会话显示、`#34` idle notice 匹配与重试唤醒/工具边界保护、`#36` usage provider label 与剩余比例 clamp、并发 session open/close 竞态保护与审批回执投递后释放守卫）零文本冲突合入，自动合并 3 个文件（`server/transport.ts`、`server/usage.ts`、`docs/catalog-discovery.md`）。核实两项 Windows 定制完整保留：`8cd0277`（`server/transport.ts` 与 `server/usage.ts` 中 `AGY_CLI_DISABLE_AUTO_UPDATE: "true"`）及 `ae803d3`（`server/catalog-cache-key.ts`、`tests/catalog-cache-key.test.ts` 与 `docs/catalog-discovery.md` 中 `APPDATA`、`LOCALAPPDATA`、`ANTIGRAVITY_APP_DATA_DIR` 大小写无关完全限定路径校验）。合并后 `npm run typecheck` 与 `npm test` 全部通过（1181 tests：1170 passed，0 failed，11 skipped）。
- **2026-12-23 同步 `aec97e5`（`v0.16.1`）**：采用 `adopt-upstream-plus-env` 策略解决 3 处冲突（`server/catalog-cache-key.ts`、`tests/catalog-cache-key.test.ts`、`docs/catalog-discovery.md`）。`server/catalog-cache-key.ts` 切换至上游 `windowsAbsolute`、`catalogDigest`、`createCatalogCacheKey(providerId, platform)` 与 `.cmd`/`.bat` 拒绝逻辑，仅保留 `APPDATA`/`LOCALAPPDATA`（连同上游已有的 `ANTIGRAVITY_APP_DATA_DIR`）在 `pathVariables` 中的完全限定路径校验；`tests/catalog-cache-key.test.ts` 采用上游全部测试并补充 3 个变量的 Windows 大小写不敏感校验用例；`docs/catalog-discovery.md` 采用上游文案并在单路径 env override 列表中补全这 3 个变量。核实 `8cd0277`（`AGY_CLI_DISABLE_AUTO_UPDATE=true`）在 `server/usage.ts` 与 `server/transport.ts` 均完好保留。合并后 `npm run typecheck` 与 `npm test` 全部通过（1124 tests：1113 passed，0 failed，11 skipped）。
- **2026-12-21 同步 `df25923`（`v0.15.0`）**：上游 11 笔提交（含原生 wire steer、只读本地 transcript/swarm subsession 投影、Swarm Board 面板与 composer pill、Windows 测试临时目录清理修复及 `v0.15.0` 发布）合入；仅 `server/transport.ts` 自动合并，零冲突、无语义重叠，完整保留本地 2 项 Windows 定制（`ae803d3` 与 `8cd0277`）。合并后 `npm run typecheck` 与 `npm test` 全部通过（1046 passed，0 failed，10 Windows-only skipped）。
- **2026-12-19 同步 `12713ae`（`v0.14.0+`）**：上游 16 笔提交（含 `v0.14.0`、`update_steps` 原生 Paseo todo 映射、原生 subagent 卡片与隐私脱敏、SDK 0.22 适配、`ce3333b` catalog 工作区目录校验、`f19afd7` model-only usage buckets 与覆盖率门禁）合入；仅 `server/catalog-cache-key.ts` 与本地 `ae803d3` 产生 1 处内容冲突，采用叠加融合（additive）保留上游 `invalidCatalogCwd` 与 `target.scope === "workspace"` 目录校验，同时继续委托本地 `computeCatalogCacheKey` 支持 Windows `agy.exe` 与大小写无关环境变量；`server/usage.ts` 与 `server/transport.ts` 自动合并并完整保留 `8cd0277`（`AGY_CLI_DISABLE_AUTO_UPDATE=true`）。合并后 `npm run typecheck` 与 `tests/catalog-cache-key.test.ts`（含 Windows 专项）及 macOS Node 24 全量 `npm test` 全部通过。
- **2026-12-18 同步 `c7a816e`（`v0.13.1+`）**：上游 `c7a816e`（`.github/workflows/windows.yml` 增加 `concurrency` `cancel-in-progress` 配置）零冲突合入，本地 2 项 Windows 定制（`ae803d3`、`8cd0277`）继续完整保留。合并后 `npm run typecheck` 与 `npm test` 全部通过（851 passed，0 failed，10 Windows-only skipped）。
- **2026-12-16 同步 `v0.13.1`（`2194654` .. `16cc584`）**：上游 `2194654`（MCP lazy proxy 基于会话预检 schema 对嵌套容器参数执行一次解包纠偏）与 `16cc584`（`v0.13.1` release）合入；`server/transport.ts` 自动合并，与本地 2 项 Windows 定制（`ae803d3`、`8cd0277`）无冲突、无功能重叠，均继续保留。合并后 `npm run typecheck` 与 `npm test` 全部通过（851 passed，0 failed，10 Windows-only skipped）。
- **2026-12-13 同步 `v0.13.0`（`b11d0c3` .. `831d394`）**：上游 `ef88e94`（命名 Antigravity providers 发现与按 owner 隔离会话配额）、`b11d0c3`（自定义 provider 槽位扩至 5 个）与 `7a1b7a9`（`session/load` 省略 `antigravity.systemPrompt.append`）合入；仅 `tests/catalog-cache-key.test.ts` 与本地 `ae803d3` 产生 1 处 import 冲突，采用叠加融合保留 `computeCatalogCacheKey`、`provider`、`DEFAULT_PROVIDER_ID` 与 `CUSTOM_PROVIDER_ID`；`server/usage.ts` 自动合并并完整保留本地 `8cd0277`（`AGY_CLI_DISABLE_AUTO_UPDATE=true`）。合并后 `npm run typecheck` 与 `npm test` 全部通过（809 passed，0 failed，10 Windows-only skipped）。
- **2026-12-11 同步 `v0.11.0`（`761a135` + `8c66f62`）**：上游 `761a135` 在 `server/catalog-cache-key.ts` 引入 `./vendor` 的 `modeMetadataFingerprint` 参与缓存键哈希，与本地 `ae803d3` 抽取的 `computeCatalogCacheKey` 产生 1 处内容冲突（`tests/catalog-cache-key.test.ts` 自动合并）。采用叠加融合（additive）策略解决：完整保留本地 `computeCatalogCacheKey`、Windows `agy.exe` 识别及环境变量大小写规范化（`ae803d3`），同时将 `modeMetadataFingerprint` 纳入哈希输入数组，不丢任何一方能力；本地 `8cd0277` 与上游无交集。合并后 `npm run typecheck` 与 `npm test` 全部通过（786 passed，0 failed，10 Windows-only skipped）。
- **2026-12-09 同步 `v0.10.1+`（`a0b9f77`、`a9a7dae`、`92fbd5d`）**：上游新增改动涉及 `watch`、`activity`、`provider`、`tool-calls` 及测试/文档/CI，与本地 Windows `agy.exe` 定制无文件重叠、零冲突合入，合并后 `npm run typecheck` 与 `npm test` 全部通过（720 passed，10 Windows-only skipped）。
- **2026-12-07 同步 `v0.10.0`（`a21038d` + `0aee7fe`）**：上游新增改动仅涉及 `watch` / `activity` / `background-tasks` / `provider` 及发布文档，与本地 Windows `agy.exe` 定制无文件重叠、无冲突，合并后 `npm run typecheck` 与 `npm test` 全部通过。
- 对齐上游 `a86bc21`（引入 `providerId` 参数与 `createCatalogCacheKey` 工厂函数重构）时，保留上游新接口与摘要前缀 `${providerId}:catalog/v1`，并在其上重放本地 Windows `agy.exe` 兼容逻辑（同时保留 `computeCatalogCacheKey` 与 `getCatalogCacheKey`）。

## 淘汰 / 回退上游评估标准
- 若上游后续原生支持 Windows `agy.exe` 识别与共享 catalog 缓存键计算，优先评估并改用上游实现、淘汰本地补丁并同步更新本文档。
