# 变更与验证记录

## 2026-12-28 · 设计深化第三十三轮：用量页模型用量表（Token 构成、可排序表、CSV 与深链排序）

在 e4255c3 基础上继续按用户“设计可以比现在优秀 100 倍，大刀阔斧调整，不限前后端”的授权深化，保持既有行为、配置格式与管理 API 兼容。详见本地报告 `docs/2026-12-28-studio-2-round33.md`。

- 后端模型 Token 构成：`LogStatsSnapshot["by_model"]` 行新增必填 `output_tokens` / `cache_creation_tokens` / `reasoning_tokens`（`logger-analytics.ts` 的 `common.by_model` 从既有 `METRIC_SQL` 映射，完整与 usage 视图都返回，与 `input_tokens` / `cache_read_tokens` / `total_tokens` 一起构成每模型完整 Token 构成）。
- 共享排序工具：`analytics-data.ts` 新增导出 `SortDirection` / `SortPreference` / `compareSortValues` / `nextSort` / `roundMetric` / `averageDurationMeta`，`AnalyticsShared.tsx` 新增导出 `SortableHeader`；`AnalyticsDashboardPage` 删除本地同名实现并改从共享模块导入，`analytics-url.ts` 改从 `analytics-data.ts` 导入排序类型。
- 用量页模型用量表：`UsagePreferences` 新增 `modelSort`（`UsageModelSortKey`：requests / error_requests / input_tokens / output_tokens / cache_read_tokens / cache_creation_tokens / cache_hit_rate / total_tokens / average_duration_ms，默认 `requests` 降序），`#usage` 深链读写 `model_sort` / `model_dir`（非默认才写、升序 `model_dir=asc`、仅非法排序参数返回 `null`）；用量页用全宽 10 列“模型用量”面板（`usage-model-usage-panel`：响应模型下钻 / 请求 / 错误 / 输入 / 输出 / 缓存读取 / 缓存创建 / 缓存命中率 / 总 Token / 平均耗时，空值排后、`aria-sort` 同步、错误 `is-error`、总 Token 加粗、空数据“暂无模型用量数据”）替换原 5 列“响应模型”表，头部“导出 CSV”（`aria-label="导出模型用量 CSV"`）调用 `downloadUsageModelCsv` / `usageModelCsv`（10 列、RFC 4180 转义、BOM、`compactgate-usage-models-YYYY-MM-DD.csv`）；“端点分布”面板改为整行（`usage-endpoint-panel`），行说明追加平均耗时并支持点击下钻 `onOpenLogs({ ...range, endpoint })`。
- 用量页布局：`responsive.css` 宽屏 `.page-appear > .usage-data-grid` 改为 `flex: 1 0 auto; min-height: min-content` 让页面纵向滚动，`.usage-data-grid` 改为 `grid-template-rows: auto auto auto`（第 1 行 Token 趋势 | 时段明细，第 2 行模型用量整行，第 3 行端点分布整行），时段明细面板体 `max-height: 340px` 内部滚动；`dashboard.css` 删除已无引用的 `.analytics-model-table` 规则。
- 验证：针对性 8 文件 / 111 项、全量 `vitest run` 521 文件 / 7,294 通过 / 1 跳过；`lint:style`、`typecheck:strict` 通过；隔离副本完整 `npm run check`（`/tmp/compactgate-r33-check-20261228193856`，`rsync` 排除仓库根 7865 运行文件）一次通过：521 个测试文件、7,294 项通过、1 项既有私有抓包 fixture 跳过，构建 798ms，EXIT 0。隔离预览 `http://127.0.0.1:64334`（PID 38621，父脚本 38375，配置目录 `.../compactgate-isolated-e2e-bdOD4Z`，合成数据 `/tmp/r33_seed.mjs` 7 行）验证：API usage 视图 summary 7 请求 / 1 错误 / 输入 1110 / 输出 172 / 缓存读取 340 / 缓存创建 30 / 推理 32 / 总 1282，`by_model` gpt-a（3/1、450/60/120/30/12/510、2000/200/1800）、claude-b（2/0、600/100/200/0/20/700、1000/375/625）、未识别模型（1/0、10/5/0/0/0/15、300/null/null）、gemini-c（1/0、50/7/20/0/0/57、300/null/null）；全新加载 `#usage?model_sort=total_tokens&model_dir=asc` 按总 Token 升序（未识别模型 15、gemini-c 57、gpt-a 510、claude-b 700）；点击“缓存命中率”降序/升序与“平均耗时”降序并写 hash `#usage?model_sort=cache_hit_rate` / `cache_hit_rate&model_dir=asc` / `average_duration_ms`，刷新恢复 `平均耗时↓`；CSV 文件名 `compactgate-usage-models-2026-12-28.csv`、10 列、按当前排序行与 `26.7%` 等命中率；模型下钻 gpt-a → `#logs?…&model=gpt-a`（3 行）返回保留排序；端点分布切 Token → `#usage?endpoint=total_tokens&model_sort=average_duration_ms`、meta 平均 1.57s/1.00s/300ms，点击 `/v1/messages` → `#logs?endpoint=%2Fv1%2Fmessages…`（2 行）；1440×900 下 Token 趋势与时段明细同行、模型用量（1140×362）与端点分布（1140×323）整行不重叠、模型表 1114==1114 无横向滚动、`max-height: 340px`、页面无横向溢出；1280×800 模型表 954==954；390×844 无页面溢出；控制台 0 错误；截图 `.playwright-mcp/r33-usage-top.png`、`r33-usage-model-table.png`。基线说明：本轮开始时根服务为外部脚本于 17:55 重建的 PID 63405（`dist/` 17:55:15/16，已含第三十轮构建），非本会话操作；交付时再次核对 PID 63405、`/api/health` 200、`dist/server/main.js` 修改时间 17:55:15 未变，本会话未写入根 `dist/`、未向 7865 发信号、未部署或切换现有服务；已按用户要求更新文档并提交推送。真实上游、生产负载与屏幕阅读器未实测。

## 2026-12-28 · 设计深化第三十二轮：端点耗时分析（端点分位耗时、可排序端点表、CSV 与深链排序）

在 3abbb87 基础上继续按用户“设计可以比现在优秀 100 倍，大刀阔斧调整，不限前后端”的授权深化，保持既有行为、配置格式与管理 API 兼容。详见本地报告 `docs/2026-12-28-studio-2-round32.md`。

- 后端端点分位与均值：`LogStatsSnapshot["by_endpoint"]` 行新增必填 `average_first_token_ms` / `average_post_first_token_ms`（完整与 usage 视图均返回）及完整视图专属可选字段 `duration_p50_ms` / `duration_p95_ms` / `first_token_p50_ms` / `first_token_p95_ms` / `post_first_token_p50_ms` / `post_first_token_p95_ms` 与 `duration_samples` / `first_token_samples` / `post_first_token_samples`；`logger-analytics.ts` 把 `readModelPercentiles` 抽成共用的 `readPartitionedPercentiles(db, options, column, partitionSql)`（沿用 `PERCENTILE_SOURCE_SQL` 闭集列与既有排名公式），新增 `readEndpointPercentiles`（按 `LOG_DISPLAY_ENDPOINT_SQL` 分区）并在完整视图并入 `by_endpoint`（`endpointBase` 统一两视图基础行），usage 视图不含分位与样本量。
- 端点耗时面板与深链：`AnalyticsDashboardPage` 导出 `EndpointSortKey = ModelSortKey`，`AnalyticsPreferences` 新增 `endpointSort`（默认 `requests` 降序），在“模型耗时”之后新增全宽“端点耗时”面板（12 列：端点可点击下钻 `onOpenLogs({ ...range, endpoint })`、请求 / 错误 / 平均总耗时 / 平均首响应 / 平均首响应后 / 总耗时 P50·P95 / 首响应 P50·P95 / 首响应后 P50·P95，错误 `is-error`，P50/P95 单元格 `title` 标明“总耗时样本 / 首响应样本 / 首响应后样本 n”，无数据时“暂无端点耗时数据”）；`analytics-url.ts` 解析/序列化 `endpoint_sort` / `endpoint_dir`（非默认才写、升序写 `endpoint_dir=asc`、非法忽略）；`analytics-data.ts` 新增 `endpointLatencyCsv`（15 列，RFC 4180 转义、BOM、空值留空）与 `downloadEndpointLatencyCsv`（`compactgate-endpoint-latency-YYYY-MM-DD.csv`），面板头部“导出 CSV”（`aria-label="导出端点耗时 CSV"`）。
- 布局：`responsive.css` 宽屏 `.analytics-detail-grid` 改为 `grid-template-rows: auto auto auto auto`，`.analytics-endpoint-latency-panel` 独占第 4 行全宽；`dashboard.css` 新增 `.analytics-endpoint-latency-panel` 单元格内边距 `9px 8px`，使 12 列在 1440 宽下为 1114px 与面板内宽一致、无横向滚动（预览首轮实测 1139px 溢出 25px 后修复）。
- 验证：针对性 8 文件 / 104 项、全量 `vitest run` 521 文件 / 7,287 通过 / 1 跳过；`lint:style`、`typecheck:strict` 通过；隔离副本完整 `npm run check` 最终 r32d（`/tmp/compactgate-r32d-check-20261228190854`）521 个测试文件、7,287 项通过、1 项既有私有抓包 fixture 跳过，构建 720ms，EXIT 0；r32b（CSS 修复前，`/tmp/compactgate-r32b-check-20261228190208`）同样通过（built 725ms）；r32（`/tmp/compactgate-r32-check-20261228185951`）命中既有 `test/server-logs.scenarios.ts` 抓包读取竞态（`JSON.parse` 读到写入中文件，单独运行 22/22 通过），r32c（`/tmp/compactgate-r32c-check-20261228190637`）命中既有 `test/account-json-health.test.ts` 钩子 10 秒超时与 `test/logger-incremental-reclaim.test.ts` 5 秒超时（两文件单独运行 81/81 通过），均未修改测试。自本轮起隔离检查副本改用 `rsync -a` 排除仓库根的 7865 运行文件（`compactgate-captures/`、`compactgate-logs.sqlite*`、`compactgate.json` 及备份、`compactgate-client-identity.json`），避免复制运行状态并与实时抓包轮转竞争。隔离预览：首次 `http://127.0.0.1:52933`（PID 74734，配置目录 `.../compactgate-isolated-e2e-dzfgWS`，合成数据 `/tmp/r32_seed.mjs` 10 行）验证 API 完整视图 `by_endpoint`（`/v1/responses` 6 请求 1 错误、平均 3500/350/3150、P50/P95 3000/6000、300/600、2700/5400、样本 6/6/6；`/v1/messages` 3 请求 1500/500/1000、1500/2500、500/750、1000/1750、样本 3/3/3；`/v1/embeddings` 1 请求 300/null/null、300/300、空分位、样本 1/0/0）与 usage 视图剥离分位/样本，深链归一化、点击排序改 hash、刷新恢复、`/v1/responses` 下钻 6 行后返回保留排序、CSV 文件名与内容、390 无溢出、0 控制台错误，并发现 1440 宽 25px 溢出；最终 `http://127.0.0.1:51050`（PID 85798，父脚本 85468，配置目录 `.../compactgate-isolated-e2e-GMyHo4`）验证修复后端点表 `scrollWidth == clientWidth == 1114`、12 列与样本 title、点击“总耗时 P95”切降序写 `#analytics?endpoint_sort=duration_p95_ms`、CSV 前三行、`/v1/messages` 下钻 3 行后返回保留排序、390 宽无页面溢出（表格 1091px 在 340px 面板内滚动）、控制台 0 错误；截图 `.playwright-mcp/r32-endpoint-panel-before-css.png`、`r32-endpoint-panel-final.png`。基线说明：本轮开始时根服务为外部脚本于 17:55 重建的 PID 63405（`dist/` 17:55:15/16，已含第三十轮构建），非本会话操作；交付时再次核对 PID 63405、`/api/health` 200、`dist/server/main.js` 修改时间 17:55:15 未变，本会话未写入根 `dist/`、未向 7865 发信号、未部署或切换现有服务；已按用户要求更新文档并提交推送。真实上游、生产负载与屏幕阅读器未实测。

## 2026-12-28 · 设计深化第三十一轮：可分享的分析视图（排序深链与复制视图链接）

在 4b00716 基础上继续按用户“设计可以比现在优秀 100 倍，大刀阔斧调整，不限前后端”的授权深化，保持既有行为、配置格式与管理 API 兼容。详见本地报告 `docs/2026-12-28-studio-2-round31.md`。

- 排序偏好与深链：`AnalyticsPreferences` 新增 `modelSort` / `modelPathSort`（`SortPreference<K>`，默认 `requests` 降序），`AnalyticsDashboardPage` 导出 `SortDirection` / `SortPreference` / `ModelSortKey` / `ModelPathSortKey`，两张表排序改为经 `onPreferencesChange` 写偏好（`toggleModelSort` / `toggleModelPathSort` 调 `nextSort`），跨页返回、刷新与分享链接保留；`current` 合并默认值以兼容缺字段偏好。`analytics-url.ts` 新增 `readSortPreference` / `writeSortPreference`：`sort`/`dir`（模型耗时 11 个键）与 `path_sort`/`path_dir`（模型路径 5 个键），仅非默认时写入，升序写 `dir=asc`、降序省略 dir，省略键仅给 `dir=asc` 时作用于 `requests`，未知键与方向忽略。
- 复制视图链接：`CopyActionButton` 从 `src/ui/logs/` 移到 `src/ui/shared/CopyActionButton.tsx`（失败反馈类改为共享 `copy-action-feedback`，样式从 `logs.css` 移到 `primitives.css`，四个日志页导入改为 `../shared/CopyActionButton.js`）；仪表盘与用量页页头新增“复制视图链接”按钮（`aria-label="复制当前分析视图链接"` / `"复制当前用量视图链接"`，复制含已同步深链的 `window.location.href`，1.6 秒“已复制”反馈与 `is-copied` 高亮，失败以 `role="status"` 提示；`.analytics-header-actions .btn.is-copied` 样式）。
- 验证：针对性 6 文件 / 63 项、全量 `vitest run` 521 文件 / 7,283 通过 / 1 跳过；`lint:style`、`typecheck:strict` 通过；隔离副本完整 `npm run check` 通过（`/tmp/compactgate-r31b-check-20261228180902`：521 个测试文件、7,283 项通过、1 项既有私有抓包 fixture 跳过，构建 707ms；首次 `/tmp/compactgate-r31-check-20261228180649` 命中既有 `test/logger-incremental-reclaim.test.ts` 5 秒超时偶发，主仓库单独运行 8/8 通过，未修改测试）。隔离预览 `http://127.0.0.1:57194`（PID 95142，配置目录 `.../compactgate-isolated-e2e-pGPqUI`，合成数据 `/tmp/r30_seed.mjs` 14 行）：全新加载 `#analytics?preset=24h&sort=duration_p95_ms&dir=asc&path_sort=cache_hit_rate&path_dir=asc` 后 hash 归一化为 `#analytics?sort=duration_p95_ms&dir=asc&path_sort=cache_hit_rate&path_dir=asc`（默认 preset 省略），模型耗时按“总耗时 P95↑”升序（未识别模型 300ms、nofirst-e 300ms、recent-f 700ms、claude-b 2.50s、gpt-a 4.00s、gemini-c 4.00s、slow-d 9.00s），模型路径按“缓存命中率↑”升序（claude-b 10%、recent-f 20%、gpt-a 50%、nofirst-e 50%、slow-d 80%、空值 gemini-c 与未识别模型排后）；点击模型路径“错误”表头 → hash `#analytics?sort=duration_p95_ms&dir=asc&path_sort=error_requests`（降序省略 path_dir）；点击模型耗时“请求” → hash `#analytics?path_sort=error_requests`（默认排序省略 sort/dir）；刷新后模型路径仍为“错误↓”（claude-b 居首）、模型耗时回到默认“请求↓”；侧栏切到日志再返回仪表盘 → hash 重写为 `#analytics?path_sort=error_requests` 且排序保留；点击“复制视图链接”→ 剪贴板得到 `http://127.0.0.1:57194/#analytics?path_sort=error_requests`，按钮显示“已复制”并加 `is-copied`，1.6 秒后恢复；剪贴板拒绝时按钮内 `role="status"` 显示“复制失败：denied”（`copy-action-feedback`），头部仍为单行 62px；用量页 `#usage?granularity=hour` 头部为 导出 CSV / 刷新 / 复制视图链接 / 查看该统计范围日志 单行，点击复制得到 `http://127.0.0.1:57194/#usage?granularity=hour`；1440 宽头部单行（操作区 746px、复制按钮 94px）、390 宽复制按钮 121×44、页面无横向溢出；控制台 0 错误。截图 `.playwright-mcp/r31-analytics-header-clean.png`、`r31-usage-header.png`、`r31-analytics-header.png`。基线说明：本轮开始时根服务已为外部脚本于 17:55 重建的 PID 63405（`dist/` 17:55:15/16，已含第三十轮构建），非本会话操作；交付时再次核对 PID 63405、`/api/health` 200、`dist/server/main.js` 修改时间 17:55:15 未变，本会话未写入根 `dist/`、未向 7865 发信号、未部署或切换现有服务；已按用户要求更新文档并提交推送。真实上游、生产负载与屏幕阅读器未实测。

## 2026-12-28 · 设计深化第三十轮：分位样本量、模型路径排序与仪表盘 CSV 导出

在 6640d8d 基础上继续按用户“设计可以比现在优秀 100 倍，大刀阔斧调整，不限前后端”的授权深化，保持既有行为、配置格式与管理 API 兼容。详见本地报告 `docs/2026-12-28-studio-2-round30.md`。

- 后端分位样本量：`LogStatsSummary` 新增 `duration_samples` / `first_token_samples` / `post_first_token_samples`（`readPercentiles` 复用既有 `row_count` 返回 `samples`，`previous.summary` 与 `overview.recent.five_minutes` 自动携带，`LogUsageSummary` 与分位字段一起排除）；完整视图 `by_model` 行新增同名三个可选字段（`readModelPercentiles` 返回 `samples`，无样本模型为 `0`，usage 视图不含）。
- 仪表盘样本量与模型路径排序：六张响应耗时卡 meta 改为“样本 n · 平均 …”；“模型耗时”表 P50/P95 单元格 `title` 标注“总耗时样本 / 首响应样本 / 首响应后样本 n”。“模型路径”表五个数值列可排序（`SortableHeader` 泛型化、`compareSortValues` 空值排后与并列保序、`nextSort` 同列切换/换列重置、`ModelPathSortKey` 含 `cache_hit_rate` 用 `cacheHitRateValue`，默认请求降序，`aria-sort` 同步）；`cacheHitRate` / `cacheHitRateValue` 移至 `analytics-data.ts` 并在 `AnalyticsShared.tsx` 重新导出；`.analytics-model-path-panel` 收紧单元格内边距（`9px 6px`）与排序按钮间距（`2px`），1440 宽下 9 列（最小内容宽 701px）全部可见、无需横向滚动。
- CSV 导出：`analytics-data.ts` 新增 `csvField`（RFC 4180 转义）、`csvDocument`（UTF-8 BOM）、`downloadCsv`、`modelLatencyCsv`（15 列：model / requests / error_requests / 三个平均 / 三个样本数 / 六个分位，空模型写“未识别模型”，空值留空）、`modelPathCsv`（11 列，`cache_hit_rate` 与表格同款字符串）、`hourProfileCsv`（hour 0–23 / requests / error_requests / total_tokens）与 `downloadModelLatencyCsv` / `downloadModelPathCsv` / `downloadHourProfileCsv`（文件名 `compactgate-model-latency|model-path|hour-profile-YYYY-MM-DD.csv`，`downloadUsageCsv` 复用 `downloadCsv`）；仪表盘“模型路径”“模型耗时”“时段分布”面板头部提供“导出 CSV”按钮（`aria-label="导出模型路径 CSV"` 等，导出当前排序后的行，无数据时不渲染）。
- 验证：针对性 7 文件 / 96 项、全量 `vitest run` 520 文件 / 7,279 通过 / 1 跳过；`lint:style`、`typecheck:strict` 通过；隔离副本完整 `npm run check` 两次通过（`/tmp/compactgate-r30-check-20261228171141` built 774ms、修复布局后 `/tmp/compactgate-r30c-check-20261228171959` built 727ms，均为 520 个测试文件、7,279 项通过、1 项既有私有抓包 fixture 跳过；中间 `/tmp/compactgate-r30b-check-20261228171736` 命中既有 `test/logger-incremental-reclaim.test.ts` 的 5 秒超时偶发，主仓库单独运行 3/3 通过，未修改测试）。隔离预览（合成数据，`/tmp/r30_seed.mjs` 注入 14 行：`r29-1`…`r29-12` 加 5 分钟内的 `r30-1`/`r30-2`，并带 input/cache token）：首次 `http://127.0.0.1:53826`（PID 1146，配置目录 `.../compactgate-isolated-e2e-78Lq5C`）验证 API 样本量、卡片“样本 n”、模型耗时单元格 title、模型路径排序与 CSV 导出，并发现模型路径表加排序箭头后宽 783px 超出 752px 左列（末列被裁）→ 以 `.analytics-model-path-panel` 收紧内边距修复；最终 `http://127.0.0.1:54280`（PID 19361，配置目录 `.../compactgate-isolated-e2e-6B7Zxz`）验证：API 完整视图 `summary` 样本 14/11/11、`overview.recent.five_minutes` 3/2/2、`by_model` 样本 gpt-a 4/4/4、claude-b 3/2/2、gemini-c 2/2/2、recent-f 2/2/2、未识别模型 1/0/0、nofirst-e 1/0/0、slow-d 1/1/1，usage 视图 summary 与 by_model 均无样本字段；卡片“样本 2 · 平均 150ms · 首个响应数据块…”“样本 3 · 平均 500ms”“样本 2 · 平均 450ms · 总耗时 − 首响应”与 24 小时“样本 11/14/11”；模型耗时 P50/P95 单元格 title（gpt-a 4/4/4、claude-b 3/2/2、未识别模型与 nofirst-e 1/0/0、slow-d 1/1/1）；模型路径表 1440 宽 726px 与面板内宽一致（无横向滚动）、表头 `请求↓[descending]` 等；真实点击排序：平均耗时降序 slow-d 9.00s → gemini-c 3.00s → gpt-a 2.50s → claude-b 1.50s → recent-f 600ms → 未识别模型 300ms → nofirst-e 300ms，升序反向（并列按原序）；缓存命中率降序 slow-d 80% → gpt-a 50% → nofirst-e 50% → recent-f 20% → claude-b 10% → 空值（gemini-c、未识别模型）排后，升序 claude-b → recent-f → gpt-a → nofirst-e → slow-d → 空值排后；错误降序 claude-b 居首；请求恢复默认；CSV 导出（Blob 拦截）：文件名 `compactgate-model-path-2026-12-28.csv` / `compactgate-model-latency-2026-12-28.csv` / `compactgate-hour-profile-2026-12-28.csv`，模型路径 CSV 按当前平均耗时降序（首行 slow-d、次行 gemini-c 缓存 `-`），模型耗时 CSV 按当前平均首响应降序（首行 `slow-d,1,0,9000,900,8100,1,1,1,9000,9000,900,900,8100,8100`、末行 `nofirst-e,1,0,300,,,1,0,0,300,300,,,,`），时段 CSV 25 行（非空 16 时 4 请求、17 时 10 请求）；1280×800、1024×768、390×844 无页面横向溢出与面板重叠（窄宽度表格在面板内滚动，390 宽模型路径头部换行高 111px）；控制台 0 错误。截图 `.playwright-mcp/r30-latency-cards.png`、`r30-model-tables-final.png`、`r30-path-fit-test.png`。本会话未写入根 `dist/`、未向 7865 发信号；核对时根服务 PID 94042（`/api/health` 200，`dist/server/main.js` 修改时间 01:11:51，与上一轮开始时一致）；未部署、未切换现有服务；已按用户要求更新文档并提交推送。真实上游、生产负载与屏幕阅读器未实测。

## 2026-12-28 · 设计深化第二十九轮：模型耗时表排序与完整均值、模型路径平均耗时、样本分组延迟画像

在 132937e 基础上继续按用户“设计可以比现在优秀 100 倍，大刀阔斧调整，不限前后端”的授权深化，保持既有行为、配置格式与管理 API 兼容。详见本地报告 `docs/2026-12-28-studio-2-round29.md`。

- 后端模型均值：`LogStatsSnapshot.by_model` 行（完整与 usage 视图）新增 `average_first_token_ms` / `average_post_first_token_ms`（`logger-analytics.ts` 的 `common.by_model` 从既有 `METRIC_SQL` 结果映射，无有效样本为 `null`），与 `average_duration_ms` 一起构成每模型完整均值。
- 仪表盘模型表：`AnalyticsDashboardPage` 的“模型耗时”表改为 12 列（响应模型 / 请求 / 错误 / 平均总耗时 / 平均首响应 / 平均首响应后 / 总耗时 P50 / 总耗时 P95 / 首响应 P50 / 首响应 P95 / 首响应后 P50 / 首响应后 P95），数值列表头改为 `SortableHeader` 按钮（默认请求降序，点同列切换方向、点其他列改为降序，空值始终排后、并列保持原顺序，`th[aria-sort]` 与 ↑/↓/↕ 同步，`dashboard.css` 增加 `.analytics-sort-button` / `.analytics-sort-arrow`），meta 改为“请求量 Top 12 · 平均 / P50 / P95（总耗时 / 首响应 / 首响应后）· 点击表头排序 · 点击模型查看日志”；“模型路径”表新增“平均耗时”列（9 列）。宽屏布局修复：`.analytics-model-latency-panel` 在 `responsive.css` 独占第三行全宽（`grid-template-rows: auto auto auto`，修复“模型路径”与“模型耗时”同处 `grid-row: 2` 互相覆盖、模型路径被遮住的问题），右栏分布网格改为 `auto minmax(0, 1fr)`，1440 宽下 12 列模型耗时表 1114px 无需横向滚动。
- 样本概览：`LogSampleGroups.tsx` 的 `buildLogSampleGroups` 累计有效首响应（非负有限 `first_token_ms`）与首响应后（`logPostFirstTokenMs`）样本，分组卡展示调用 / 失败 / 成功率 / 平均耗时 / 平均首响应 / 平均首响应后（`logs.css` 指标网格改为 3 列，无样本显示 `-`），排序新增“平均耗时最高 / 平均首响应最慢 / 平均首响应后最慢”（延迟排序无样本分组排后、并列按调用数降序），说明文案更新。
- 验证：针对性 8 文件 / 112 项、全 UI 113 文件 / 915 项、场景 44 文件 / 546 项通过；`lint:style`、`typecheck:strict`、`git diff HEAD --check` 通过；隔离副本完整 `npm run check` 两次通过（布局修复前 `/tmp/compactgate-r29-check-20261228164324`、修复后 `/tmp/compactgate-r29b-check-20261228164952`）：520 个测试文件、7,276 项通过、1 项既有私有抓包 fixture 跳过，构建 753ms / 773ms。隔离预览（合成数据）首次 `http://127.0.0.1:64377`（PID 50877）验证 API 完整/usage `by_model` 均值与排序交互，发现并修复宽屏布局重叠；最终 `http://127.0.0.1:50060`（PID 63347，配置目录 `.../compactgate-isolated-e2e-5BzwdM`，注入 `r29-1`…`r29-12`）验证：API `by_model` 六行均值（gpt-a 4 请求 2500/250/2250、claude-b 3 请求 1500/500/1500、gemini-c 2 请求 3000/300/2700、未识别模型与 nofirst-e 1 请求 300/null/null、slow-d 1 请求 9000/900/8100），usage 视图一致；1440×900 下“模型路径”（含平均耗时，9 列）与全宽“模型耗时”（12 列、表宽 1114px 与面板等宽无横向滚动）无重叠，网格行 376/475/483，右栏 221/630 对齐；真实点击“平均首响应后”表头：降序 slow-d 8.10s → gemini-c 2.70s → gpt-a 2.25s → claude-b 1.50s → 空值两组排后（`aria-sort="descending"`），再点升序 claude-b → gpt-a → gemini-c → slow-d → 空值仍排后（`aria-sort="ascending"`），点“请求”回到默认降序；模型耗时表 slow-d 下钻跳转 `#logs?...&model=slow-d` 仅 1 行；样本概览 6 组展示三项均值（无样本显示 `-`），排序调用最多 / 失败最多 / 平均耗时最高 / 平均首响应最慢 / 平均首响应后最慢均正确（无样本排后）；1280×800、1024×768、390×844 无页面横向溢出与重叠；控制台 0 错误。截图 `.playwright-mcp/r29-model-table-final.png`、`r29-samples-final.png`、`r29-mobile-model-table.png`。本会话未写入根 `dist/`、未向 7865 发信号；核对时根服务 PID 94042（`/api/health` 200，`dist/server/main.js` 修改时间 01:11:51，与上一轮开始时一致）；未部署、未切换现有服务；已按用户要求更新文档并提交推送。真实上游、生产负载与屏幕阅读器未实测。

## 2026-12-28 · 设计深化第二十八轮：响应耗时趋势分位化（每小时/每日 P50 / P95）

在 2642ed3 基础上继续按用户“设计可以比现在优秀 100 倍，大刀阔斧调整，不限前后端”的授权深化，保持既有行为、配置格式与管理 API 兼容。详见本地报告 `docs/2026-12-28-studio-2-round28.md`。

- 后端趋势分位：`LogStatsSnapshot` 的 `trend` 与 `daily_trend` 行（`LogTrendPercentiles`）新增 `duration_p50_ms` / `duration_p95_ms` / `first_token_p50_ms` / `first_token_p95_ms` / `post_first_token_p50_ms` / `post_first_token_p95_ms`；`logger-analytics.ts` 新增 `readTrendPercentiles`（复用 `PERCENTILE_SOURCE_SQL` 闭集列与既有排名公式，`base AS MATERIALIZED` 单次扫描按 UTC 小时与 `calendar_tz` 日历日分区，一次返回 `hourly` / `daily` 两个 Map），完整与 usage 视图一致携带，无样本桶为 `null`。
- 前端图表与仪表盘：`AnalyticsTrendPoint` / `emptyTrendPoint` 携带六个分位字段，`groupTrend` 在小时与 `daily_trend` 映射时复制分位（无 `daily_trend` 折叠小时为天保持 `null`）；`AnalyticsTrendChart` 新增 `stat: "average" | "p50" | "p95"`，按所选统计绘制总耗时 / 首响应 / 首响应后三条序列并同步图例（“总耗时 P50 / 首响应 P50 / 首响应后 P50”）、aria-label（“总耗时、首响应与首响应后 P50 趋势”）、读数（“P50 1.20s，首响应 P50 300ms，首响应后 P50 800ms”）与空态；`AnalyticsPreferences.latencyTrend` 默认 `average` 并写入 `#analytics?trend=p50|p95`，仪表盘“响应耗时趋势”面板新增“平均 / P50 / P95”分段（`aria-label="耗时趋势统计"`），meta 改为“按小时/按天 · 总耗时 / 首响应 / 首响应后”。
- 验证：针对性 7 文件 / 91 项、全 UI 113 文件 / 911 项、场景 44 文件 / 546 项通过；隔离副本完整 `npm run check` 通过：520 个测试文件、7,272 项通过、1 项既有私有抓包 fixture 跳过，`check:diff`、`lint:style`、`typecheck:strict` 与构建通过（`built in 703ms`；此前两次隔离运行各有一个既有计时敏感测试偶发失败，主仓库单独运行通过，未修改测试）。隔离预览 `http://127.0.0.1:52324`（合成数据，PID 1954）验证：API 两日范围 `daily_trend` 12-27（5 请求）200/5000、100/500、100/4500 与 12-28（6 请求）1000/9000、200/400、800/8600，`trend` 12-27T02:00Z 1000/5000、200/500、800/4500 等四桶，usage 与完整视图 `trend`/`daily_trend` 一致；`#analytics?from=2026-12-27&to=2026-12-28&trend=p95` 图例/aria/读点（12/27 10时 P95 5.00s、首响应 P95 500ms、首响应后 P95 4.50s；12/28 09时 9.00s / 400ms / 8.60s）、P50 与平均切换及 hash（`trend=p50` / 省略 `trend`）、7 日按天分位、12/25 空态与 `trend=median` 非法回落平均；控制台 0 错误。本会话未写入根 `dist/`、未向 7865 发信号；核对时根服务 PID 94042（`/api/health` 200，`dist/server/main.js` 修改时间 01:11:51，与上一轮开始时一致）；未部署、未切换现有服务；已按用户要求更新文档并提交推送。真实上游、生产负载与屏幕阅读器未实测。

## 2026-12-28 · 设计深化第二十七轮：仪表盘自定义日期范围与延迟上期对比

在 e3f06ac 基础上继续按用户“设计可以比现在优秀 100 倍，大刀阔斧调整，不限前后端”的授权深化，保持既有行为、配置格式与管理 API 兼容。详见本地报告 `docs/2026-12-28-studio-2-round27.md`。

- 偏好与深链：`AnalyticsPreferences` 新增 `customRange: { from, to } | null`（本地日历日，`dateInputsToRange` 校验：开始不晚于结束、最多 31 天）；`analytics-url.ts` 在 `#analytics` hash 读写 `from` / `to`，自定义范围生效时序列化 `from` / `to` 并省略 `preset`，读取时合法自定义范围优先于 `preset`，反转、超过 31 天或只给一端忽略，默认值不写入。
- 仪表盘自定义范围：页头预设组旁复用 `DateRangePicker`（无自定义显示“自定义日期”，生效高亮并显示日期范围；桌面单行 180px、触发器左右内边距 8px，移动端整行；视觉隐藏标签保留可访问名），应用后以自定义 `AnalyticsRange` 调 `useLogStats`，无效范围显示 `error-banner` 且不改变统计；跨度 ≤2 个日历日按小时、否则按天；范围标签 `MM/DD–MM/DD`（单日 `MM/DD`、跨年带年份）；点击任一预设清空 `customRange`。
- 延迟卡上期对比：`analytics-data.ts` 抽出 `percentChangeLabel`（`periodDeltaLabel` 复用并保持原措辞）；所选范围的首响应、总耗时、首响应后三张 P50 / P95 卡在上一周期有同名分位时追加“较上一周期 P50 ±x% · P95 ±y%”（基准为 0 或任一侧缺失的项省略，无 `previous` 不显示），分区副标题更新为“近 5 分钟与所选范围 · P50 / P95、平均值与上期变化”。
- 验证：针对性 4 文件 / 49 项、全 UI 112 文件 / 906 项、场景 44 文件 / 546 项通过；隔离副本完整 `npm run check` 通过：519 个测试文件、7,266 项通过、1 项既有私有抓包 fixture 跳过，`check:diff`、`lint:style`、`typecheck:strict` 与构建通过（`built in 759ms`）。隔离预览 `http://127.0.0.1:61638`（合成数据，PID 24160）验证：`#analytics?from=2026-12-20&to=2026-12-21` 单行页头（picker 180px）、标签 `历史范围 · 12/20–12/21`、触发器 `2026/12/20 - 12/21` 高亮、预设均未按下、请求 4 / 错误 1 / Token 600、按小时粒度、延迟卡 400ms/500ms、1.00s/4.00s、1.60s/3.50s 与“较上一周期 P50 +60.0% · P95 +25.0% / +25.0% / +190.9% · P95 +25.0%”与 API `previous` 分位一致；日历面板选“近 7 天”应用 → hash `#analytics?from=2026-12-22&to=2026-12-28`、标签 `历史范围 · 12/22–12/28`、请求 2 / Token 1.1K、按天；点击“30 天”预设 → hash `#analytics?preset=30d`、触发器恢复“自定义日期”、请求 8、上期无样本不显示对比；非法反转 hash 全新加载回落 24 小时；自定义范围“查看该统计范围日志”跳转 `#logs?from=…&to=…&tz=Asia%2FShanghai` 4 行；390×844 移动端 picker 整行 366×44 且无横向溢出；控制台 0 错误。本会话未写入根 `dist/`、未向 7865 发信号；核对时根服务 PID 94042（`/api/health` 200，`dist/server/main.js` 修改时间 01:11:51，与上一轮开始时一致）；未部署、未切换现有服务；已按用户要求更新文档并提交推送。真实上游、生产负载与屏幕阅读器未实测。

## 2026-12-28 · 设计深化第二十六轮：首响应后耗时全链路（每模型分位、趋势与详情）

在 6c55d0b 基础上继续按用户“设计可以比现在优秀 100 倍，大刀阔斧调整，不限前后端”的授权深化，保持既有行为、配置格式与管理 API 兼容。详见本地报告 `docs/2026-12-28-studio-2-round26.md`。

- 后端每模型首响应后分位与趋势平均值：`readModelPercentiles` 与 `readPercentiles` 共用 `PERCENTILE_SOURCE_SQL` 闭集列（`duration_ms` / `first_token_ms` / `post_first_token_ms`），完整统计 `by_model` 行新增 `post_first_token_p50_ms` / `post_first_token_p95_ms`（usage 视图不含）；`METRIC_SQL` 增 `AVG(post_first_token_ms) AS average_post_first_token_ms` 并进入 `LogStatsMetric`（趋势、模型、端点等桶与 usage 摘要均携带平均值，`LogUsageSummary` 仍排除分位数）；`readPercentiles` 移除 `average` 返回，`readSummary` 平均值由 metric 提供。
- 仪表盘与日志详情：`AnalyticsTrendPoint` / `groupTrend` 增加 `average_post_first_token_ms`（按请求数加权）；`AnalyticsTrendChart` 在 `average_duration_ms` 模式存在首响应后样本时叠加 `.is-tertiary` 点线（图例“平均首响应后”、`aria-label="平均总耗时、首响应与首响应后趋势"`、读数追加“首响应后 x”），`dashboard.css` 增加样式；“模型耗时”表新增“首响应后 P50 / 首响应后 P95”两列（10 列）并更新两处 meta；`log-utils.ts` 抽出 `logPostFirstTokenMs`，日志详情摘要条（6 列）与性能区新增“首响应后（总耗时 − 首响应）”，`logs.css` 摘要条改为 6 列。
- 验证：针对性 5 文件 / 78 项、全 UI 111 文件 / 901 项、场景 44 文件 / 546 项通过；隔离副本完整 `npm run check` 通过：518 个测试文件、7,261 项通过、1 项既有私有抓包 fixture 跳过，`check:diff`、`lint:style`、`typecheck:strict` 与构建通过（`built in 731ms`）。隔离预览 `http://127.0.0.1:54329`（合成数据，PID 88827）验证：API `summary` 首响应后 P50 900 / P95 37000 / 平均 8066.67，`by_model` 为 `claude-x`（500/40000、300/3000、600/37000）与 `gpt-a`（1200/9000、300/1000、900/8000），`trend` 05:00Z 桶平均首响应后 400、06:00Z 桶 9600，usage 摘要携带平均值且不含两分位数；`#analytics` 模型耗时表 10 列与两行值正确、三线趋势图（图例 3 项、`is-tertiary`、读数“12/28 14时：7.64s，首响应 867ms，首响应后 9.60s”）；`#logs?open=pm-5` 摘要条 6 项（首响应后 37.00s）与性能区“首响应后（总耗时 − 首响应）37.00s”，`pm-6`（无首响应）显示 `-`；控制台 0 错误。本会话未写入根 `dist/`、未向 7865 发信号；核对时根服务 PID 94042（`/api/health` 200，`dist/server/main.js` 修改时间 01:11:51，与上一轮开始时一致）；未部署、未切换现有服务；已按用户要求更新文档并提交推送。真实上游、生产负载与屏幕阅读器未实测。

## 2026-12-28 · 设计深化第二十五轮：首响应后耗时画像（总耗时 − 首响应）

在 1d2086d 基础上继续按用户“设计可以比现在优秀 100 倍，大刀阔斧调整，不限前后端”的授权深化，保持既有行为、配置格式与管理 API 兼容。详见本地报告 `docs/2026-12-28-studio-2-round25.md`。

- 后端首响应后耗时：`logger-helpers.ts` 新增唯一表达式 `LOG_POST_FIRST_TOKEN_MS_SQL`（`duration_ms - first_token_ms`，仅两者非负有效且 `duration_ms >= first_token_ms`，否则 `NULL`）；`LogPageOptions` 新增 `minPostFirstTokenMs` / `maxPostFirstTokenMs`，`buildWhereClause`、`readFilteredFacets`、`pageAsync` 快路径与 `GET /api/logs/recent`（`min_post_first_token_ms` / `max_post_first_token_ms`，正安全整数，非法 400）纳入。完整统计新增 `post_first_token_histogram`（复用 `DURATION_BUCKETS` 7 档边界）、`slowest_post_first_token_requests`（Top 5）与 summary 的 `post_first_token_p50_ms` / `post_first_token_p95_ms` / `average_post_first_token_ms`（`readPercentiles` 泛化为闭集列并返回平均值，`previous.summary` 与近 5 分钟同步）；usage 视图 `Omit` 与 `LogUsageSummary` 排除。
- 日志页与仪表盘：`AnalyticsDurationHistogram` / `AnalyticsSlowestRequests` 的 `metric` 增加 `"post_first_token"`；仪表盘在首响应一行之后新增“首响应后耗时分布”（柱体点击用 `minPostFirstTokenMs` / `maxPostFirstTokenMs` 下钻日志）与“最慢首响应后耗时”（点击在日志中打开），并在“响应耗时”区新增近 5 分钟与所选范围两张首响应后 P50 / P95 卡。日志页新增“最小首响应后耗时”“最大首响应后耗时”下拉、摘要、chip、清除、导出、保存视图清洗与摘要、样本范围文案，URL/query/实时合并/重放/匹配与 `useLogFeed` / `useStudioPageModels` / `StudioPageOutlet` 全部贯通。
- 验证：针对性 9 文件 / 128 项、全 UI 111 文件 / 901 项、场景 44 文件 / 546 项通过；隔离副本完整 `npm run check` 通过：518 个测试文件、7,261 项通过、1 项既有私有抓包 fixture 跳过，`check:diff`、`lint:style`、`typecheck:strict` 与构建通过（`built in 735ms`）。隔离预览 `http://127.0.0.1:49796`（合成数据，PID 69606）验证：API 首响应后 P50 1500 / P95 37000 / 平均 9560，`post_first_token_histogram` 7 桶（0/0/2含1错/1/1/0/1），`slowest_post_first_token_requests` 顺序 `pt-5`…`pt-1`，usage 不含两字段与三 summary 字段，`min_post_first_token_ms=1000` → `pt-2`/`pt-4`/`pt-5`、`max_post_first_token_ms=1000` → `pt-1`/`pt-3`、组合与非法 400；`#analytics` “首响应后耗时分布”“最慢首响应后耗时”位于首响应一行之后、6 张分位卡（24 小时首响应后 1.50s / 37.00s，平均 9.56s）、错误柱与按钮文案正确；点击 `在日志中查看首响应后耗时 1–3s 的请求` 跳转 `#logs?min_post_first_token_ms=1000&max_post_first_token_ms=3000…` 仅 `pt-2` 与两枚 chip、摘要正确；`#logs?min_post_first_token_ms=1000` 三行、下拉改选 ≥ 10 秒 → 仅 `pt-5`、移除 chip 恢复 7 行；`#samples` 范围“首响应后耗时 ≥ 1.00s · 首响应后耗时 < 10.00s”；最慢行 `pt-5` 跳转 `#logs?open=pt-5` 并展开详情（总耗时 40.00s、首响应 3.00s）；控制台 0 错误。本会话未写入根 `dist/`、未向 7865 发信号；核对时根服务 PID 94042（`/api/health` 200，`dist/server/main.js` 修改时间 01:11:51，与上一轮开始时一致）；未部署、未切换现有服务；已按用户要求更新文档并提交推送。真实上游、生产负载与屏幕阅读器未实测。

## 2026-12-28 · 设计深化第二十四轮：首响应耗时画像（首响应分布与最慢首响应）

在 bceccfc 基础上继续按用户“设计可以比现在优秀 100 倍，大刀阔斧调整，不限前后端”的授权深化，保持既有行为、配置格式与管理 API 兼容。详见本地报告 `docs/2026-12-28-studio-2-round24.md`。

- 后端首响应直方图与最慢首响应：`LogStatsSnapshot` 新增 `first_token_histogram: LogDurationBucket[]` 与 `slowest_first_token_requests: LogSlowestRequest[]`（usage 视图 `Omit` 排除）；`logger-analytics.ts` 新增 `FIRST_TOKEN_BUCKET_KEY_SQL`（复用 `DURATION_BUCKETS` 的 7 档边界按 `first_token_ms` 分桶）与 `first_token` UNION 维度；抽出 `readHistogram` 与 `readSlowestRow` 供总耗时/首响应复用；`readSlowestFirstTokenRequests` 取带首响应与耗时样本的请求按 `first_token_ms DESC, time DESC, request_id` Top 5。
- 仪表盘首响应面板：`AnalyticsDurationHistogram` 与 `AnalyticsSlowestRequests` 新增可选 `metric: "duration" | "first_token"`（默认 `duration`，既有文案与 aria-label 不变）；`AnalyticsDashboardPage` 在“响应耗时趋势 / 耗时分布”之后新增“首响应分布”与“最慢首响应”面板，首响应分布柱体点击调用 `onOpenLogs({ ...range, minFirstTokenMs?, maxFirstTokenMs? })` 跳转日志页按该档首响应区间筛选，最慢首响应点击在日志页打开该请求；`onOpenLogs` 类型补两个首响应字段。
- 验证：针对性 4 文件 / 73 项、全 UI 110 文件 / 894 项、场景 44 文件 / 545 项通过；隔离副本完整 `npm run check` 通过：517 个测试文件、7,251 项通过、1 项既有私有抓包 fixture 跳过，`check:diff`、`lint:style`、`typecheck:strict` 与构建通过（`built in 766ms`）。隔离预览 `http://127.0.0.1:57081`（合成数据，PID 44422）验证：API 首响应 P50 600 / P95 8000 / 平均 2066，`first_token_histogram` 7 桶（1/1/1+1错/1/1/0/0，无样本 `tt-6` 不落入），`slowest_first_token_requests` 顺序 `tt-5`(8000)、`tt-4`(1500)、`tt-3`(600,502)、`tt-2`(180)、`tt-1`(50)，usage 不含两字段；`#analytics` 新增“首响应分布”“最慢首响应”面板位于“耗时分布”之后，首响应分布 aria-label/note/错误柱/按钮文案与最慢首响应五行主值及“总耗时”副信息正确；点击 `在日志中查看首响应 300ms–1s 的请求` 跳转 `#logs?min_first_token_ms=300&max_first_token_ms=1000…` 仅 `tt-3` 一行与两枚 chip、摘要正确；点击最慢首响应 `tt-5` 跳转 `#logs?open=tt-5` 并展开详情（总耗时 9.00s、首响应 8.00s）；控制台 0 错误。本会话未写入根 `dist/`、未向 7865 发信号；核对时根服务 PID 94042（`/api/health` 200，`dist/server/main.js` 修改时间 01:11:51，与上一轮开始时一致）；未部署、未切换现有服务；已按用户要求更新文档并提交推送。真实上游、生产负载与屏幕阅读器未实测。

## 2026-12-28 · 设计深化第二十三轮：首响应耗时筛选（最小 / 最大首响应）

在 811eb68 基础上继续按用户“设计可以比现在优秀 100 倍，大刀阔斧调整，不限前后端”的授权深化，保持既有行为、配置格式与管理 API 兼容。详见本地报告 `docs/2026-12-28-studio-2-round23.md`。

- 后端首响应耗时筛选：`LogPageOptions` 新增 `minFirstTokenMs` / `maxFirstTokenMs`，`buildWhereClause` 追加 `first_token_ms >= ?` / `first_token_ms < ?`（无首响应样本的 `NULL` 行不命中任一阈值）；`readPageSnapshot` 过滤分流、`readFilteredFacets` 匹配 CTE 与 `logger.ts` `pageAsync` 快路径纳入；`GET /api/logs/recent` 解析 `min_first_token_ms` / `max_first_token_ms`（正安全整数，0 / 负数 / 小数 / 非数字返回 400）。
- 日志页与筛选贯通：URL hash（`min_first_token_ms` / `max_first_token_ms`，非法值忽略）、`LogFilterState` / `LogPageQuery` / `logPageQueryKey` / `isUnfilteredQuery`、`fetchLogPage`、实时合并/重放/匹配末尾可选参数、`useLogFeed` 状态与 hash、`log-views.ts` 清洗与摘要、导出 `filters`、`useStudioPageModels`（`onLogDrilldown` 写入、四个重置入口清空）、`LogsPage`“最小首响应”（全部首响应 / ≥ 500ms / ≥ 1 秒 / ≥ 3 秒 / ≥ 10 秒 / 自定义值）与“最大首响应”（全部首响应 / < 100ms / < 500ms / < 1 秒 / < 3 秒 / 自定义值）下拉、摘要、chip 与清除、`LogSamplesPage` 范围文案全部贯通；与最小/最大耗时组合可区分首响应慢与生成慢。
- 验证：针对性 6 文件 / 94 项、全 UI 110 文件 / 893 项、场景 44 文件 / 545 项通过；隔离副本完整 `npm run check` 通过：517 个测试文件、7,249 项通过、1 项既有私有抓包 fixture 跳过，`check:diff`、`lint:style`、`typecheck:strict` 与构建通过（`built in 756ms`）。隔离预览 `http://127.0.0.1:51633`（合成数据，PID 26648）验证：API `min_first_token_ms=1000` → `ft-3`、`ft-2`（`ft-4` 无样本排除），`max_first_token_ms=1000` → `ft-5`、`ft-1`，`min_duration_ms=1000&max_first_token_ms=1000` → `ft-5`，`min_first_token_ms=1000&max_duration_ms=5000` → `ft-2`，非法值均 400；`#logs?min_first_token_ms=1000` 行 `ft-3`、`ft-2`、摘要“筛选首响应 ≥ 1.00s”、chip“首响应 ≥ 1.00s ×”；下拉改选“≥ 3 秒”后 hash `min_first_token_ms=3000`、行仅 `ft-3`；再选“< 500ms”后无行、摘要与两枚 chip 正确；移除最小首响应 chip 后 hash `max_first_token_ms=500`、行仅 `ft-1`；组合深链 `#logs?min_duration_ms=1000&max_first_token_ms=1000` 行仅 `ft-5`，`#samples?min_first_token_ms=1000&max_duration_ms=5000` 范围“耗时 < 5.00s · 首响应 ≥ 1.00s”；控制台 0 错误。本会话未写入根 `dist/`、未向 7865 发信号；核对时根服务 PID 94042（`/api/health` 200，`dist/server/main.js` 修改时间 01:11:51，与上一轮开始时一致）；未部署、未切换现有服务；已按用户要求更新文档并提交推送。真实上游、生产负载与屏幕阅读器未实测。

## 2026-12-28 · 设计深化第二十二轮：每模型首响应耗时 P50 / P95

在 c7f3212 基础上继续按用户“设计可以比现在优秀 100 倍，大刀阔斧调整，不限前后端”的授权深化，保持既有行为、配置格式与管理 API 兼容。详见本地报告 `docs/2026-12-28-studio-2-round22.md`。

- 后端每模型首响应分位数：`logger-analytics.ts` 的 `readModelPercentiles(db, options, column)` 泛化为按闭集列 `duration_ms` / `first_token_ms` 分区计算每模型 P50 / P95（同一排名公式、只统计该列非负有效样本）；完整统计视图把 `first_token_p50_ms` / `first_token_p95_ms` 与既有 `duration_p50_ms` / `duration_p95_ms` 一并并入 `by_model` 行（`LogStatsSnapshot.by_model` 行新增可选字段；usage 视图的 `by_model` 不含这四个字段）。
- 仪表盘“模型耗时”面板：meta 改为“请求量 Top 12 · 总耗时与首响应 P50 / P95 · 点击查看该模型日志”，表头改为 响应模型 / 请求 / 错误 / 平均 / 总耗时 P50 / 总耗时 P95 / 首响应 P50 / 首响应 P95，空值显示 `-`，错误格 `is-error`，点击模型仍按精确响应模型下钻。
- 验证：针对性 4 文件 / 71 项、全 UI 109 文件 / 887 项、场景 44 文件 / 544 项通过；隔离副本完整 `npm run check` 通过：516 个测试文件、7,241 项通过、1 项既有私有抓包 fixture 跳过，`check:diff`、`lint:style`、`typecheck:strict` 与构建通过（`built in 746ms`；首次隔离运行仅 `server-startup-cleanup` 的 `bind fails=true` 时序项失败，单独重跑 2/2 通过后在全新副本完整通过）。隔离预览 `http://127.0.0.1:62510`（合成数据，PID 7413）验证：`/api/logs/stats` 的 `summary` 首响应 40/100、总耗时 100/500，`by_model` 为 `gpt-a`（5/1/300/300/500/60/100）、`claude-x`（2/0/60/50/70/20/30）、`null`（1/1/80/80/80/`null`/`null`），`view=usage` 的 `by_model` 不含分位数字段；`#analytics` “模型耗时”面板 8 列表头与三行文本正确（`未识别模型` 首响应两列为 `-`），点击 `gpt-a` 跳转 `#logs?…&model=gpt-a`（5 行 ml-5…ml-1、chip“gpt-a ×”“限定时间与模型 ×”、摘要“显示 5 / 共 5 条 · 已存储 8 条”）；控制台 0 错误。本会话未写入根 `dist/`、未向 7865 发信号；核对时根服务 PID 94042（`/api/health` 200，`dist/server/main.js` 修改时间 01:11:51，与上一轮开始时一致）；未部署、未切换现有服务；已按用户要求更新文档并提交推送。真实上游、生产负载与屏幕阅读器未实测。

## 2026-12-28 · 设计深化第二十一轮：日志页自定义日历日期范围

在 04bcbdb 基础上继续按用户“设计可以比现在优秀 100 倍，大刀阔斧调整，不限前后端”的授权深化，保持既有行为、日志 API、URL 合同与用量页默认行为兼容。详见本地报告 `docs/2026-12-28-studio-2-round21.md`。

- 选择器复用：`DateRangePicker` 新增可选 `triggerLabel`（覆盖触发器文案，日志页未限定日历范围时显示“选择日期”）与 `active`（日历范围生效时触发器加 `is-active`）；样式补 `.usage-date-trigger.is-active`、日志工具栏宽度与窄屏整行规则。
- 日志下钻辅助：`log-time-presets.ts` 新增 `logDrilldownDateInputs(drilldown, now?)`（下钻换算为含首尾本地日历日输入，无下钻 / 非法 / 倒置 / 超过 31 天回退默认近 7 天）、`applyLogDateRange(drilldown, from, to)`（复用 `dateInputsToRange` 生成带 `calendar_tz` 的本地日历日范围并保留精确 `model`，含 `null`）与 `logDrilldownRange(drilldown)`（日历下钻返回 `YYYY-MM-DD → YYYY-MM-DD` 与“本地日历日 · 含首尾”）。
- 日志页与样本页：`LogsPage` 工具栏快捷窗口后渲染 `DateRangePicker`，应用调用 `onDrilldownChange(applyLogDateRange(...))` 写入 hash（`from` / `to` / `tz` / `model`），下钻“开始时间范围”下拉改用 `logDrilldownRange`；`LogSamplesPage` 范围文案复用同一 helper。
- 验证：针对性 5 文件 / 100 项、全 UI 109 文件 / 887 项、场景 44 文件 / 544 项通过；隔离副本完整 `npm run check` 通过：516 个测试文件、7,241 项通过、1 项既有私有抓包 fixture 跳过，`check:diff`、`lint:style`、`typecheck:strict` 与构建通过（`built in 776ms`）。隔离预览 `http://127.0.0.1:49621`（合成数据，PID 98526）验证：API 日历日过滤（昨天 `dr-3`、今天 `dr-5`/`dr-4`、今天 + `model=gpt-a` 仅 `dr-4`）；`#logs` 选择器选“昨天”应用后 hash 写入 `from`/`to`/`tz`、行仅 `dr-3`、触发器“2026/12/27 - 12/27”高亮、下拉“2026-12-27 → 2026-12-27 / 本地日历日 · 含首尾”、chip“限定时间与模型 ×”；带 `model=gpt-a` 的日历下钻应用“昨天”后保留 `model=gpt-a` 与“gpt-a ×”chip；点击“最近 24 小时”后去掉 `tz`、触发器回到“选择日期”、预设高亮并保留模型；窄屏 390×844 选择器整行 366px、触发器高 44、弹层 352px 位于视口内且无横向溢出；`#samples` 范围显示“开始时间：2026-12-27 → 2026-12-27（本地日历日 · 含首尾）”；控制台 0 错误。本会话未写入根 `dist/`、未向 7865 发信号；核对时根服务 PID 94042（`/api/health` 200，`dist/server/main.js` 修改时间 01:11:51，与上一轮开始时一致）；未部署、未切换现有服务；已按用户要求更新文档并提交推送。真实上游、生产负载与屏幕阅读器未实测。

## 2026-12-28 · 设计深化第二十轮：模型耗时画像（每模型总耗时 P50 / P95）

在 209923d 基础上继续按用户“设计可以比现在优秀 100 倍，大刀阔斧调整，不限前后端”的授权深化，保持既有行为、配置格式与管理 API 兼容。详见本地报告 `docs/2026-12-28-studio-2-round20.md`。

- 后端每模型分位数：`logger-analytics.ts` 新增 `readModelPercentiles`，用 `ROW_NUMBER()/COUNT() OVER (PARTITION BY (LOG_EFFECTIVE_MODEL_SQL) ORDER BY duration_ms)` 计算每个有效响应模型的总耗时 P50 / P95（排名公式与 `readPercentiles` 相同，只统计非负有效耗时样本），只在完整统计视图按模型键并入 `by_model` 行的 `duration_p50_ms` / `duration_p95_ms`（`LogStatsSnapshot.by_model` 行新增可选字段；usage 视图的 `by_model` 不含这两个字段）。
- 仪表盘“模型耗时”面板：`AnalyticsDashboardPage` 在“模型路径”之后新增全宽表格面板（meta “请求量 Top 12 · 总耗时 P50 / P95 · 点击查看该模型日志”），列 响应模型 / 请求 / 错误 / 平均 / P50 / P95，耗时用 `formatDurationMs(roundMetric(...))`（空值 `-`），错误数大于 0 用 `is-error`，模型按钮点击 `onOpenLogs({ ...range, model })` 复用精确响应模型下钻。
- 验证：隔离副本完整 `npm run check` 通过：516 个测试文件、7,236 项通过、1 项既有私有抓包 fixture 跳过，`check:diff`、`lint:style`、`typecheck:strict` 与构建通过（`built in 767ms`）。隔离预览 `http://127.0.0.1:54947`（合成数据，PID 77058）验证：`/api/logs/stats?overview=1` 的 `by_model` 为 `gpt-a`（5/1/300ms/300ms/500ms）、`claude-x`（2/0/60ms/50ms/70ms）、`null`（1/0/80ms/80ms/80ms），`view=usage` 的 `by_model` 不含分位数字段；`#analytics` “模型耗时”面板位于“模型路径”之后，表头与三行文本正确、仅 `gpt-a` 错误格带 `is-error`，点击 `gpt-a` 跳转 `#logs?from=…&to=…&tz=…&model=gpt-a`（5 行、chip“gpt-a ×”“限定时间与模型 ×”、摘要“筛选响应模型：gpt-a · 已限定时间”）；控制台 0 错误。本会话未写入根 `dist/`、未向 7865 发信号；核对时根服务 PID 94042（`/api/health` 200，`dist/server/main.js` 修改时间 01:11:51，与上一轮开始时一致）；未部署、未切换现有服务；已按用户要求更新文档并提交推送。真实上游、生产负载与屏幕阅读器未实测。

## 2026-12-28 · 设计深化第十九轮：错误摘要分布与精确筛选

在 c05b677 基础上继续按用户“设计可以比现在优秀 100 倍，大刀阔斧调整，不限前后端”的授权深化，保持既有行为、配置格式与管理 API 兼容。详见本地报告 `docs/2026-12-28-studio-2-round19.md`。

- 后端 `by_error` 与 `error_summary`：`LOG_ERROR_SUMMARY_SQL = NULLIF(TRIM(error_summary), '')` 定义在 `logger-helpers.ts`；`ANALYTICS_ROWS_SQL` 增选 `error_summary`，完整视图 UNION 新增 `error` 维度（非空摘要按请求数降序 Top 12）并映射 `LogStatsSnapshot.by_error`（`LogErrorBucket`，usage 的 `Omit` 排除）；`LogPageOptions.errorSummary`（`(LOG_ERROR_SUMMARY_SQL) = ?`）纳入 `buildWhereClause`、`readFilteredFacets` 与 `pageAsync` worker 分流；`GET /api/logs/recent?error_summary=` 匹配前裁剪，空值、纯空白或超过 8192 字符返回 400。
- 日志页：`LogFilterState`/`LogPageQuery`/URL `error_summary`（空/空白忽略、读取时裁剪）、`fetchLogPage`、实时合并/重放/匹配末尾 `errorSummaryFilter`、`useLogFeed` 状态与 hash、`LogsPage` 摘要、chip“错误：… ×”、清除、导出、保存视图清洗与摘要、样本页范围；`LogDetailPanel`/`LogMobileCard` 新增“筛同错误”（`.log-detail-filter-error`，仅 `error_summary` 非空时显示，写入裁剪后的摘要）。
- 仪表盘“错误摘要”面板：`AnalyticsDashboardPage` 在“结果分布 + 最慢请求”之后新增全宽面板（meta “错误请求 Top 12 · 占错误请求 · 点击按该错误摘要筛选日志”，占比分母为 `summary.error_requests`，砖红色条，meta 含 Token 与平均耗时，点击 `onOpenLogs({ ...range, errorSummary })`）；`StudioPageOutlet` 的 `LogDrilldownTarget` 与 `useStudioPageModels.onLogDrilldown` 接受并写入 `errorSummary`，其余跳转入口重置。
- 共享组件：`CustomSelect.closeAndFocusTrigger` 的焦点恢复从 `requestAnimationFrame` 改为同步 `triggerRef.current?.focus()`，避免延迟的 `focusin` 关掉同一帧内新打开的下拉（全量负载下 `test/ui-log-endpoint-status-filter.test.tsx` 偶发失败的根因）。
- 验证：隔离副本完整 `npm run check` 通过：516 个测试文件、7,234 项通过、1 项既有私有抓包 fixture 跳过，`check:diff`、`lint:style`、`typecheck:strict` 与构建通过（`built in 695ms`）。验证中第一次隔离运行的 `test/server-startup-cleanup.test.ts` 3 秒探针等待超时（环境性时序，单独重跑通过，与本次改动无关），重跑时的 `CustomSelect` 焦点竞态修复后新副本完整通过。隔离预览 `http://127.0.0.1:51810`（合成数据，PID 73776）验证：`?error_summary=upstream%20failed` 返回 ee-2、ee-1（首尾空白同样命中）、`?error_summary=Overloaded%20(overloaded_error)&status_code=500` 返回 ee-3、空/纯空白返回 400；`/api/logs/stats?overview=1` 的 `by_error` 两桶（2/2/0/850ms 与 1/1/12/300ms），usage 不含 `by_error`；`#analytics` 错误摘要面板两行占比 66.7% / 33.3%，点击 `upstream failed` 跳转 `#logs?error_summary=upstream+failed&from=…`（2 行、chip“错误：upstream failed ×”）；新开 `#logs` 展开无摘要行无“筛同错误”按钮，展开 ee-3 点击“筛同错误”得到 `#logs?error_summary=Overloaded+%28overloaded_error%29&open=ee-3`（1 行、chip）；控制台 0 错误。本会话未写入根 `dist/`、未向 7865 发信号；核对时根服务 PID 94042（`/api/health` 200，`dist/server/main.js` 修改时间 01:11:51，与上一轮开始时一致）；未部署、未切换现有服务；已按用户要求更新文档并提交推送。真实上游、生产负载与屏幕阅读器未实测。

## 2026-12-28 · 设计深化第十八轮：端点与状态码精确筛选、精确下钻

在 5eeca4c 基础上继续按用户“设计可以比现在优秀 100 倍，大刀阔斧调整，不限前后端”的授权深化，保持既有行为、配置格式与管理 API 兼容。详见本地报告 `docs/2026-12-28-studio-2-round18.md`。

- 后端 `endpoint` / `status_code`：`LOG_DISPLAY_ENDPOINT_SQL` 从 `logger-analytics.ts` 移到 `logger-helpers.ts`，统计“端点分布”与日志筛选共用（path 去查询串，空 path 回退 `endpoint` 列）；`LogPageOptions.endpoint`（`(LOG_DISPLAY_ENDPOINT_SQL) = ?`）与 `statusCode`（`status = ?`）纳入 `buildWhereClause`、`readFilteredFacets` 与 `pageAsync` worker 分流；`GET /api/logs/recent?endpoint=&status_code=` 对空/超长（>8192）endpoint 与 100–599 之外的 status_code 返回 400。
- 日志页：`LogFilterState`/`LogPageQuery`/URL `endpoint`、`status_code`（未知/非法忽略）、`fetchLogPage`、实时合并/重放/匹配末尾 `endpointFilter`/`statusCodeFilter`、`useLogFeed` 状态与 hash、`LogsPage`“端点”下拉（已加载行去重 + 当前值）与“状态码”下拉（200/400/401/403/404/429/500/502/503/504 + 当前值）、摘要、chip“端点：X × / 状态码：X ×”、清除、导出、保存视图清洗与摘要、样本页范围；`LogDetailPanel`/`LogMobileCard` 新增“筛同端点”“筛同状态码”（`.log-detail-filter-endpoint` / `.log-detail-filter-status`）。
- 仪表盘精确下钻：端点分布点击改为 `onOpenLogs({ ...range, endpoint })`，状态码分布改为 `onOpenLogs({ ...range, statusCode })`（替换原来的 `search` 子串匹配）；`StudioPageOutlet` 的 `onLogDrilldown`/`openLogs` 共用类型提为 `LogDrilldownTarget` 并加入两个字段；`useStudioPageModels.onLogDrilldown` 接受并写入，其余跳转入口重置。
- 验证：隔离副本完整 `npm run check` 通过：515 个测试文件、7,227 项通过、1 项既有私有抓包 fixture 跳过，`check:diff`、`lint:style`、`typecheck:strict` 与构建通过（`built in 773ms`）。隔离预览 `http://127.0.0.1:64703`（合成数据，PID 38216）验证：`?endpoint=%2Fv1%2Fresponses` 返回 ep-2、ep-1（不含 `/v1/responses/compact`）、`?endpoint=%2Fv1%2Fmessages&status_code=502` 返回 ep-3、`?status_code=200` 返回 ep-5、ep-4、ep-1、`?endpoint=`/`?status_code=99`/`?status_code=abc` 返回 400；`#analytics` 端点分布点击 `/v1/responses` 跳转 `#logs?endpoint=%2Fv1%2Fresponses&from=…`（2 行、chip“端点：/v1/responses ×”），状态码分布点击 502 跳转 `#logs?status_code=502&from=…`（2 行、chip“状态码：502 ×”）；`#logs` “端点”下拉 4 项与“状态码”下拉 11 项、组合筛选（1 行 ep-3）、移除 chip 恢复、展开 ep-3 点击“筛同端点”“筛同状态码”得到 `#logs?endpoint=%2Fv1%2Fmessages&status_code=502&open=ep-3`；控制台 0 错误。本会话未写入根 `dist/`、未向 7865 发信号；核对时根服务 PID 94042（`/api/health` 200，`dist/server/main.js` 修改时间 01:11:51，来自上一轮记录的外部脚本重建，与本轮开始时一致）；未部署、未切换现有服务；已按用户要求更新文档并提交推送。真实上游、生产负载与屏幕阅读器未实测。

## 2026-12-28 · 设计深化第十七轮：结果分类词汇、`by_outcome`、结果筛选/筛同结果与结果分布

在 c4f4733 基础上继续按用户“设计可以比现在优秀 100 倍，大刀阔斧调整，不限前后端”的授权深化，保持既有行为、配置格式与管理 API 兼容。详见本地报告 `docs/2026-12-28-studio-2-round17.md`。

- 共享结果词汇：新增 `src/shared/stream-outcome.ts`（`STREAM_OUTCOME_LABELS` 8 个分类、`STREAM_OUTCOMES`、`isStreamOutcome`、`streamOutcomeLabel`，`null`/未知 → “未记录结果”）；`logger-helpers.ts` 的 `readStreamOutcome` 与 `api-log-routes.ts` 的参数校验复用 `isStreamOutcome`。
- 统计 `by_outcome`：`LogStatsSnapshot.by_outcome`（`LogOutcomeBucket { outcome, requests, error_requests, total_tokens, average_duration_ms }`），完整视图 UNION 新增 `outcome` 维度（`CASE WHEN stream_outcome IN (…)` 把未知历史值并入 `null` 桶，按请求数降序 Top 12），usage 视图 `Omit` 排除。
- 日志 `outcome` 筛选：`GET /api/logs/recent?outcome=` 空值 → `stream_outcome IS NULL`、已知枚举精确匹配、非法值 400；`LogPageOptions.outcome`、`buildWhereClause`、`readFilteredFacets` 与 `pageAsync` worker 分流纳入；日志页“结果”下拉（全部结果 / 8 分类 / 未记录结果）、URL `outcome`、chip“结果：X ×”、摘要、导出、保存视图清洗/摘要/应用、样本页范围、`useLogFeed` 状态与实时合并；日志详情“筛同结果”按钮（`.log-detail-filter-outcome`）把该请求的 `stream_outcome ?? null` 写入筛选。
- 仪表盘“结果分布”面板：`AnalyticsDashboardPage` 新增面板（meta “按结果分类 · 点击查看该结果日志”），行显示请求数、错误/Token/平均耗时，错误分类或含错误行用 `is-error` 砖红条，点击调用 `onOpenLogs({ ...range, outcome })`；与“最慢请求”同处 `.analytics-chart-grid`；`useStudioPageModels.onLogDrilldown` 接受并写入 `outcome`，其余跳转入口重置。
- 验证：隔离副本完整 `npm run check` 通过：514 个测试文件、7,222 项通过、1 项既有私有抓包 fixture 跳过，`check:diff`、`lint:style`、`typecheck:strict` 与构建通过（`built in 706ms`）。隔离预览 `http://127.0.0.1:58013`（合成数据，PID 10355）验证：`/api/logs/stats?overview=1` 的 `by_outcome` 六桶、`view=usage` 不含该字段、`outcome=timeout`/`outcome=`/`outcome=client_cancel`/`outcome=exploded`（400）筛选；`#analytics` 结果分布 6 行，点击“超时”下钻 `#logs?outcome=timeout&from=…&to=…&tz=…`（1 行、chip“结果：超时 ×”）；`#logs` “结果”下拉 10 项、选择“客户端取消”写入 `outcome=client_cancel`、移除 chip 恢复 7 行、展开 `oc-cancel-1` 点击“筛同结果”得到 `#logs?outcome=client_cancel&open=oc-cancel-1`；控制台 0 错误。核对时根服务为 PID 94042（01:11:56 起，`/api/health` 200），根 `dist/server/main.js` 修改时间 01:11:51，来自 `scripts/restart-service.sh` 01:11:44 的构建重启日志，早于本会话 01:13:57 的首个源码改动，非本会话触发；本会话未写入根 `dist/`、未向 7865 发信号、未部署或切换现有服务；已按用户要求更新文档并提交推送。真实上游、生产负载与屏幕阅读器未实测。

## 2026-12-28 · 设计深化第十六轮：最大耗时筛选、耗时区间与直方图下钻

在 7032100 基础上继续按用户“设计可以比现在优秀 100 倍，大刀阔斧调整，不限前后端”的授权深化，保持既有行为、配置格式与管理 API 兼容。详见本地报告 `docs/2026-12-28-studio-2-round16.md`。

- 后端 `max_duration_ms`：`LogPageOptions.maxDurationMs`（`duration_ms < ?`，严格小于的毫秒正整数）；`GET /api/logs/recent?max_duration_ms=` 对 0、负数、小数与非数字返回 400；`buildWhereClause`、`readFilteredFacets` 与 `pageAsync` worker 分流纳入，可与 `min_duration_ms` 组合为 `[min, max)`。
- 日志页最大耗时筛选：`LogFilterState`/`LogPageQuery`/URL `max_duration_ms`、`fetchLogPage`、实时合并/重放/匹配、`useLogFeed` 状态与 hash、`LogsPage`“最大耗时”下拉（全部耗时 / < 100ms / < 1 秒 / < 5 秒 / 自定义值）、摘要、chip“耗时 < X ×”、清除、导出 `filters.maxDurationMs`、保存视图清洗与摘要、样本页范围。
- 耗时分布直方图下钻：`AnalyticsDurationHistogram` 在有 `onOpenBucket` 时把有请求的柱体渲染为按钮（容器 `role="group"`、`aria-label="在日志中查看 <桶> 的请求"`），`AnalyticsDashboardPage` 点击调用 `onOpenLogs({ ...range, minDurationMs?, maxDurationMs? })`（首档仅 max、末档仅 min）；`useStudioPageModels.onLogDrilldown` 接受并写入 `minDurationMs`/`maxDurationMs`。
- 验证：隔离副本完整 `npm run check` 通过：513 个测试文件、7,215 项通过、1 项既有私有抓包 fixture 跳过，`check:diff`、`lint:style`、`typecheck:strict` 与构建通过（`built in 763ms`）。隔离预览 `http://127.0.0.1:53126`（合成数据，PID 87995）验证：`/api/logs/recent?max_duration_ms=100` 返回 5 条（1/1/2/5/6ms）、`?min_duration_ms=3000&max_duration_ms=10000` 返回 2 条（3852ms、9609ms）、非法 `max_duration_ms` 返回 400；`#analytics` 耗时分布 7 档中 3 个有请求的档为按钮（其余 4 档为不可点 span），点击 `3–10s` 跳转 `#logs?min_duration_ms=3000&max_duration_ms=10000&from=…&to=…&tz=…` 显示 2 行（3.85s、9.61s）与 chip“耗时 ≥ 3.00s × / 耗时 < 10.00s ×”，点击 `< 100ms` 跳转 `#logs?max_duration_ms=100&from=…`（无 min）显示 5 行；`#logs?max_duration_ms=100` 显示 5 行与 chip“耗时 < 100ms ×”，日志页“最大耗时”下拉选项与选择写入 `max_duration_ms=100`，复制筛选链接包含 `max_duration_ms=100`；控制台 0 错误；本会话未写入根 `dist/` 或向 7865 发信号，根服务保持 PID 15001、根 `dist/` 指纹 `a0eb9776…`、`/api/health` 200；未部署、未切换现有服务；已按用户要求更新文档并提交推送。真实上游、生产负载与屏幕阅读器未实测。

## 2026-12-28 · 设计深化第十五轮：耗时分布直方图、范围 P50 / P95 与最慢请求

在 12071c4 基础上继续按用户“设计可以比现在优秀 100 倍，大刀阔斧调整，不限前后端”的授权深化，保持既有行为、配置格式与管理 API 兼容。详见本地报告 `docs/2026-12-28-studio-2-round15.md`。

- 耗时分布直方图：`LogStatsSnapshot` 新增 `duration_histogram`（7 档 `LogDurationBucket { min_ms, max_ms, requests, error_requests }`，`DURATION_BUCKETS` 同时生成 SQL CASE 与响应桶，`ANALYTICS_ROWS_SQL` 增选 `request_id`），usage 视图 `Omit` 排除；`durationBucketLabel` 生成 `< 100ms` / `100–300ms` / `300ms–1s` / `1–3s` / `3–10s` / `10–30s` / `≥ 30s`；`AnalyticsDurationHistogram` 复用 `.analytics-hour-*` 柱状样式（7 列、错误砖红叠底、P50/P95/峰值/样本数说明与 aria-label），仪表盘新增“耗时分布”面板与“响应耗时趋势”并排。
- 范围 P50 / P95：仪表盘“响应耗时”区新增 `${rangeLabel}首响应 P50 / P95` 与 `${rangeLabel}总耗时 P50 / P95` 两张卡（读取 `summary` 已有分位数与平均值），与近 5 分钟两张卡组成 2×2 网格。
- 最慢请求：`LogStatsSnapshot` 新增 `slowest_requests`（`readSlowestRequests` 在完整视图查询带耗时样本的总耗时 Top 5，含 request_id/time/status/route/endpoint/response_model/duration_ms/first_token_ms/is_error），usage 视图 `Omit` 排除；`AnalyticsSlowestRequests` 面板与“时段分布”并排，点击行经 `AnalyticsDashboardPage.onOpenLog` → `StudioPageOutlet.openLogRequest` 在日志页深链打开（`#logs?open=<request_id>`）；移动端三行布局。
- 验证：隔离副本完整 `npm run check` 通过：513 个测试文件、7,210 项通过、1 项既有私有抓包 fixture 跳过，`check:diff`、`lint:style`、`typecheck:strict` 与构建通过（`built in 785ms`）。隔离预览 `http://127.0.0.1:64016`（合成数据，PID 66356）验证：`/api/logs/stats?overview=1` 返回 `duration_histogram`（`<100ms` 5、`1–3s` 1、`3–10s` 2）与 `slowest_requests` 5 条（9611/3846/1279/6/6ms 降序），`view=usage` 不含这两个字段；`#analytics` 4 张耗时卡、耗时分布 7 柱（aria-label 与 note 含 P50 6ms / P95 9.61s / 平均 1.84s）、最慢请求 5 行且点击首行跳转 `#logs?open=45d8c8f6-…` 并展开 9.61s 请求；375px 视口无横向溢出；控制台 0 错误；本会话未写入根 `dist/` 或向 7865 发信号，根服务保持 PID 15001、根 `dist/` 指纹 `a0eb9776…`、`/api/health` 200；未部署、未切换现有服务；已按用户要求更新文档并提交推送。真实上游、生产负载与屏幕阅读器未实测。

## 2026-12-28 · 设计深化第十四轮：分布桶平均耗时、响应耗时趋势首响应叠加与样本分组平均耗时

在 c162e9e 基础上继续按用户“设计可以比现在优秀 100 倍，大刀阔斧调整，不限前后端”的授权深化，保持既有行为、配置格式与管理 API 兼容。详见本地报告 `docs/2026-12-28-studio-2-round14.md`。

- 分布桶平均耗时：`LogStatsSnapshot` 的 `by_model`、`by_endpoint`、`by_status`、`by_credential` 桶新增 `average_duration_ms: number | null`（`src/shared/types.ts`），`src/server/logger-analytics.ts` 经 `readFiniteNumber(row.average_duration_ms)` 映射 `METRIC_SQL` 既有的 `AVG(duration_ms)`；usage 视图仍不包含 `by_status`/`by_credential`。`platformBreakdown` 按请求数加权平均（仅统计有耗时样本的行，无样本返回 null）；`AnalyticsDashboardPage` 新增 `averageDurationMeta`，把“平均 X”追加到来源分布、响应模型、端点分布、状态码分布、凭据分布行的 meta（null 时不显示）。
- 响应耗时趋势首响应叠加：`AnalyticsTrendChart` 耗时模式在存在 `average_first_token_ms` 样本时叠加 `is-secondary` 玉色虚线（图例“平均首响应”，`aria-label`“平均总耗时与首响应趋势”，悬停与读数追加“，首响应 x”）；无样本保持“平均总耗时趋势”。`dashboard.css` 新增 `.analytics-chart-line.is-secondary` 与虚线图例色块。
- 样本分组平均耗时：`LogSampleGroups` 分组累计 `durationTotal` 并新增“平均耗时”指标列（`formatDurationMs(Math.round(durationTotal / count))`）；`logs.css`/`responsive.css` 加宽指标列。
- 验证：隔离副本完整 `npm run check` 通过：513 个测试文件、7,207 项通过、1 项既有私有抓包 fixture 跳过，`check:diff`、`lint:style`、`typecheck:strict` 与构建通过（`built in 764ms`）。隔离预览 `http://127.0.0.1:58559`（合成数据，PID 44679）验证：`/api/logs/stats?overview=1` 四类桶均返回 `average_duration_ms`（`/v1/responses` 3 次平均 1285.33ms、`/v1/responses/compact` 1 次 7ms、502 4 次平均 965.75ms），`view=usage` 不含 `by_credential`/`by_status`；`#analytics` 来源/模型/端点/状态码/凭据分布行显示“平均 966ms / 1.28s / 7ms”，响应耗时趋势 `aria-label`“平均总耗时趋势”且无首响应虚线（合成 502 无首响应样本，叠加由单测覆盖），时段分布仍渲染；`#samples` 分组显示“平均耗时”1.28s/7ms；控制台 0 错误；本会话未写入根 `dist/` 或向 7865 发信号，根服务保持 PID 15001、根 `dist/` 指纹 `a0eb9776…`、`/api/health` 200；未部署、未切换现有服务；已按用户要求更新文档并提交推送。真实上游、生产负载与屏幕阅读器未实测。

## 2026-12-28 · 设计深化第十三轮：保存的日志筛选视图、复制筛选链接与命令面板日志搜索

在 3557e40 基础上继续按用户“设计可以比现在优秀 100 倍，大刀阔斧调整，不限前后端”的授权深化，保持既有行为、配置格式与管理 API 兼容。详见本地报告 `docs/2026-12-28-studio-2-round13.md`。

- 保存的筛选视图：新增 `src/ui/logs/log-views.ts`（localStorage 键 `compactgate-log-views`，最多 20 个、名称 40 字符，逐项校验并规范化筛选，存储失败返回 false）与 `LogSavedViews` 组件；日志页工具栏下方显示已存视图（应用 / × 删除）与“保存当前筛选”内联命名表单（自动聚焦、Escape 取消、同名覆盖、无筛选禁用）。
- 复制筛选链接：日志页头部新增“复制筛选链接”（`.logs-copy-filter-link`），把当前完整筛选编码为 `#logs?…` 链接复制到剪贴板并显示已复制反馈。
- 命令面板日志搜索：`CommandPalette` 支持 `extraCommands(query)`，`buildLogSearchCommand` 生成“在日志中搜索“…””；执行时清空其他筛选并跳转日志页写入搜索。
- 验证：隔离副本完整 `npm run check` 通过：513 个测试文件、7,207 项通过、1 项既有私有抓包 fixture 跳过，`check:diff`、`lint:style`、`typecheck:strict` 与构建通过（`built in 778ms`）。隔离预览 `http://127.0.0.1:57743`（合成数据）验证：`#logs?status=error&q=502` 保存视图“错误搜索”（输入自动聚焦、localStorage 规范化写入），重新加载后应用恢复 `#logs?status=error&q=502` 与 chip，删除后存储清空；“复制筛选链接”复制完整筛选地址并显示已复制；命令面板输入 `502` 显示“在日志中搜索“502””，Enter 后跳转 `#logs?q=502`；控制台 0 错误；本会话未写入根 `dist/` 或向 7865 发信号，根服务保持 PID 15001、根 `dist/` 指纹 `a0eb9776…`、`/api/health` 200；未部署、未切换现有服务；已按用户要求更新文档并提交推送。真实上游、生产负载与屏幕阅读器未实测。

## 2026-12-28 · 设计深化第十二轮：慢请求筛选、总览最近错误与时段分布

在 12c9000 基础上继续按用户“设计可以比现在优秀 100 倍，大刀阔斧调整，不限前后端”的授权深化，保持既有行为、配置格式与管理 API 兼容。详见本地报告 `docs/2026-12-28-studio-2-round12.md`。

- 最小耗时筛选：`GET /api/logs/recent?min_duration_ms=`（正整数毫秒）只返回 `duration_ms >= 阈值` 的记录并约束分面计数、复用统计只读 worker（`readFilteredFacets` 路径）；日志筛选 URL `#logs?min_duration_ms=…` 同步，筛选区新增“最小耗时”下拉（全部 / ≥ 1 秒 / ≥ 5 秒 / ≥ 30 秒 / URL 自定义值）、chip、摘要、清除与导出 `filters.minDurationMs`；0、负数、小数、非数字返回 400。
- 总览最近错误：`DashboardRecentErrors` 从全局窗口筛出最近 5 条错误（时间、状态、通道、模型、耗时、错误摘要），点击在日志中打开；“查看全部错误”清空其他筛选并切到日志页错误筛选。
- 时段分布：`hourlyProfile(trend)` 按浏览器本地小时把 UTC 小时桶折叠为 24 桶；`AnalyticsHourProfile` 渲染 24 柱（错误占比砖红叠底、峰值摘要与说明）；仪表盘新增“时段分布”面板。
- 验证：隔离副本完整 `npm run check` 通过：512 个测试文件、7,201 项通过、1 项既有私有抓包 fixture 跳过，`check:diff`、`lint:style`、`typecheck:strict` 与构建通过（`built in 758ms`）。隔离预览 `http://127.0.0.1:56527`（合成数据）验证：`min_duration_ms=1000` 只返回 3846ms 记录、非法阈值 400；`#logs?min_duration_ms=1000` chip“耗时 ≥ 1.00s ×”与 1 条记录，下拉切到“≥ 5 秒”后 hash 为 `min_duration_ms=5000` 且 0 条；总览“最近错误”面板显示 2 条错误（3.85s / 6ms），点击跳转 `#logs?open=…` 并展开，“查看全部错误”跳转 `#logs?status=error`（chip“错误 ×”、2 条）；`#analytics`“时段分布”面板 24 柱、峰值摘要与错误叠色；控制台 0 错误；本会话未写入根 `dist/` 或向 7865 发信号，根服务保持 PID 15001、根 `dist/` 指纹 `a0eb9776…`、`/api/health` 200；未部署、未切换现有服务；已按用户要求更新文档并提交推送。真实上游、生产负载与屏幕阅读器未实测。

## 2026-12-28 · 设计深化第十一轮：凭据维度贯通与响应耗时趋势

在 319c313 基础上继续按用户“设计可以比现在优秀 100 倍，大刀阔斧调整，不限前后端”的授权深化，保持既有行为、配置格式与管理 API 兼容。详见本地报告 `docs/2026-12-28-studio-2-round11.md`。

- 凭据精确筛选：`GET /api/logs/recent?key_name=`（空值=未标注凭据）按上游凭据标签精确过滤并约束分面计数、复用统计只读 worker（`request_log_facets` 无凭据列，走 `readFilteredFacets`）；日志筛选 URL `#logs?key_name=…` 同步；日志详情新增“筛同凭据”；导出 JSON 的 `filters` 带上 `keyName`。
- 凭据分布：`/api/logs/stats` 完整视图新增 `by_credential`（Top 12：请求、错误、总 Token，未标注凭据 `credential: null`）；仪表盘新增“凭据分布”面板（与端点、状态码面板并排三列），点击行按凭据精确筛选并带上当前统计范围。
- 响应耗时趋势：`groupTrend` 为每个时段计算平均总耗时与平均首响应（SQL 桶直接取值，合并小时桶时按请求数加权）；仪表盘新增“响应耗时趋势”面板（`AnalyticsTrendChart` 支持 `average_duration_ms`，按耗时格式化坐标与读数）。
- 验证：隔离副本完整 `npm run check` 通过：510 个测试文件、7,193 项通过、1 项既有私有抓包 fixture 跳过，`check:diff`、`lint:style`、`typecheck:strict` 与构建通过（`built in 765ms`）。隔离预览 `http://127.0.0.1:54904`（合成数据）验证：`by_credential` 与 `by_status` 返回、`key_name=` 精确/未标注筛选与超长 400、`view=usage` 不含两字段；仪表盘三张分布面板并排（凭据分布显示“未标注凭据 / Synthetic isolated fixture”）、“响应耗时趋势”面板（`aria-label="平均总耗时趋势"`、数据点 `6ms`、无错误线）；点击凭据行跳转日志并带 `key_name`、时间范围与 chip，详情“筛同凭据”写入 hash，`#logs?key_name=` 显示“凭据：未标注凭据 ×”且可移除；控制台 0 错误；本会话未写入根 `dist/` 或向 7865 发信号，根服务保持 PID 15001、根 `dist/` 指纹 `a0eb9776…`、`/api/health` 200；未部署、未切换现有服务；已按用户要求更新文档并提交推送。真实上游、生产负载与屏幕阅读器未实测。

## 2026-12-27 · 设计深化第十轮：仪表盘端点/状态码分布、用量页环比与日志导出诊断 JSON

在 a2a7f33 基础上继续按用户“设计可以比现在优秀 100 倍，大刀阔斧调整，不限前后端”的授权深化，保持既有行为、配置格式与管理 API 兼容。详见本地报告 `docs/2026-12-27-studio-2-round10.md`。

- 仪表盘分布补全：`/api/logs/stats` 完整视图新增 `by_status`（状态码 Top 12：请求、错误、总 Token）；仪表盘新增“端点分布”（既有 `by_endpoint`）与“状态码分布”面板，点击行把端点或状态码写入日志搜索并带上当前统计范围（`onOpenLogs`/`onLogDrilldown` 支持 `search`）。
- 用量页环比：`/api/logs/stats?view=usage&compare=previous` 返回 `previous: { from, to, summary }`（含 RPM/TPM）；用量页“总 Token”“请求”卡显示较上一周期变化。
- 日志导出：新增 `src/ui/logs/log-export.ts`，日志页“导出 JSON”把当前已加载记录按诊断白名单序列化为 `{ version, exported_at, filters, count, entries }` 下载（不含正文、请求头、凭据与自由文本错误）。
- 验证：隔离副本完整 `npm run check` 通过：509 个测试文件、7,185 项通过、1 项既有私有抓包 fixture 跳过，`check:diff`、`lint:style`、`typecheck:strict` 与构建通过。隔离预览 `http://127.0.0.1:53542`（合成数据）验证：`/api/logs/stats?compare=previous&overview=1` 返回 `by_status`（502 一条、错误 1）与 `previous` 窗口，`view=usage&compare=previous` 返回含 `average_rpm` 的 `previous` 且不含 `by_status`，`compare=next` 返回 400；仪表盘新增“端点分布”“状态码分布”面板（`/v1/responses` 与 `502` 各 1 条，502 行带 `.is-error` 色条），点击 502 行跳转日志页并带 `q=502` 与统计范围，筛选 chip 显示“搜索：502 ×”；点击“导出 JSON”触发 `application/json` Blob 下载（文件名 `compactgate-logs-2026-12-27T15-59-44-309Z.json`，`version: 1`、`count: 1`、筛选含 `search: "502"` 与下钻范围、条目为诊断白名单字段）；用量页“总 Token”“请求”卡显示“较上一周期持平 / 上一周期无数据”；控制台 0 错误；本会话未写入根 `dist/` 或向 7865 发信号，根服务保持 PID 15001、根 `dist/` 指纹 `a0eb9776…`、`/api/health` 200；未部署、未切换现有服务；已按用户要求更新文档并提交推送。真实上游、生产负载与屏幕阅读器未实测。

## 2026-12-27 · 设计深化第九轮：仪表盘上一周期对比、响应模型精确筛选与配置放弃更改

在 543c29e 基础上继续按用户“设计可以比现在优秀 100 倍，大刀阔斧调整，不限前后端”的授权深化，保持既有行为、配置格式与管理 API 兼容。详见本地报告 `docs/2026-12-27-studio-2-round9.md`。

- 上一周期对比（后端）：`GET /api/logs/stats?compare=previous` 在完整视图附带等长前移窗口 `previous: { from, to, summary }`（含耗时与首响应分位数）；`view=usage` 或非法取值返回 400，未带参数时响应不变。
- 仪表盘环比（前端）：`useLogStats`/`fetchLogStats` 支持 `compare: "previous"`，历史范围三张指标卡显示“较上一周期 ±x.x% / 持平 / 上一周期无数据”（`periodDeltaLabel`）。
- 响应模型精确筛选：`GET /api/logs/recent?response_model=`（空值=未识别模型）按有效响应模型精确过滤并约束分面计数、走只读 worker；日志筛选 URL `#logs?response_model=…` 同步；日志详情新增“筛同模型”。
- 放弃草稿：`discard_form` 动作还原已保存配置并重新锚定草稿版本；配置保存栏新增“放弃更改”两步确认，放弃后未保存标题标记与 `beforeunload` 一并解除。
- 验证：隔离副本完整 `npm run check` 通过：507 个测试文件、7,180 项通过、1 项既有私有抓包 fixture 跳过，`check:diff`、`lint:style`、`typecheck:strict` 与构建通过。隔离预览 `http://127.0.0.1:51686`（合成数据）验证：`/api/logs/stats?compare=previous` 返回前移窗口、非法 `compare` 与 `view=usage&compare=previous` 返回 400；注入 502 请求后仪表盘三张历史指标卡显示“上一周期无数据 / 较上一周期持平”；日志详情出现“筛同模型（未识别模型）”，点击后地址栏写入 `response_model=`、chip 显示“响应模型：未识别模型 ×”，API `response_model=` 返回该记录而 `response_model=gpt-a` 为 0 条；配置页修改“基础地址”草稿后点击“放弃更改”出现两步确认，确认后字段还原、标题回到“配置 · CompactGate”、保存栏回到干净状态且离页不再触发离开确认；本会话未写入根 `dist/` 或向 7865 发信号，根服务保持 PID 15001、根 `dist/` 指纹 `a0eb9776…`、`/api/health` 200；未部署、未切换现有服务；已按用户要求更新文档并提交推送。真实上游、生产负载与屏幕阅读器未实测。

## 2026-12-27 · 设计深化第八轮：SQLite 正文按需查看、复制正文与样本分组下钻

在 49f2c5b 基础上继续按用户“设计可以比现在优秀 100 倍，大刀阔斧调整，不限前后端”的授权深化，保持既有行为、配置格式与管理 API 兼容。详见本地报告 `docs/2026-12-27-studio-2-round8.md`。

- SQLite 正文按需查看（后端）：新增 `StoredLogBodies` 类型、`RequestLogger.getStoredBodies` 与 `GET /api/logs/:request_id/body`（仅 `body_status=present` 返回 200 与 `cache-control: no-store`；不存在 404、重复 ID 409、已清理 410、未保存 404）；列表、SSE 与按 ID 元数据响应仍不返回正文。
- SQLite 正文查看器（前端）：新增 `LogStoredBodyViewer`，仅 `body_status=present` 时显示，点击“查看 SQLite 正文”后按需加载四阶段正文（入站请求/上游请求/上游响应/客户端响应），支持键盘切页签、复制正文、失败重试。
- 复制正文：`CopyActionButton` 抽取为独立模块；抓包正文面板与 SQLite 正文面板新增“复制正文”。
- 样本分组下钻：样本概览每组新增“在日志中查看”，把该分组的通道、上游 Host 与模型搜索写入日志筛选并跳转日志页；窄屏与平板布局同步调整。
- 验证：隔离副本完整 `npm run check` 通过：505 个测试文件、7,170 项通过、1 项既有私有抓包 fixture 跳过，`check:diff`、`lint:style`、`typecheck:strict` 与构建通过。隔离预览 `http://127.0.0.1:65298`（合成数据；仅预览临时配置经 PATCH 开启 `logging.persist_body=true`）验证：日志详情出现“SQLite 正文”区，点击“查看 SQLite 正文”按需加载四阶段正文并切换页签，入站请求与客户端响应内容正确，“复制正文”复制当前正文；抓包正文面板同样显示“复制正文”；样本概览分组点击“在日志中查看”跳到 `#logs?route=primary&host=127.0.0.1%3A1&q=synthetic` 并显示对应筛选与 1 条记录；本会话未写入根 `dist/` 或向 7865 发信号，根服务保持 PID 15001、根 `dist/` 指纹 `a0eb9776…`、`/api/health` 200；未部署、未切换现有服务；已按用户要求更新文档并提交推送。真实上游、生产负载与屏幕阅读器未实测。

## 2026-12-27 · 设计深化第七轮：日志复制为 cURL、快捷时间范围、深链按 ID 读取与未保存草稿保护

在 d78fa4a 基础上继续按用户“设计可以比现在优秀 100 倍，大刀阔斧调整，不限前后端”的授权深化，保持既有行为、配置格式与管理 API 兼容。详见本地报告 `docs/2026-12-27-studio-2-round7.md`。

- 日志复制为 cURL：新增 `src/ui/logs/log-curl.ts` 的 `buildLogCurlCommand`，用方法、客户端路径与已保留入站正文生成 POSIX 单引号转义的 `curl -sS` 命令（流式请求加 `-N`、非 GET 加 `-X`、有正文加 `content-type` 与 `--data-raw`，请求头未持久化时不补造）；`LogDetailRow` 把诊断/链接复制收敛为共用 `CopyActionButton` 并新增“复制 cURL”按钮。
- 日志快捷时间范围：新增 `src/ui/logs/log-time-presets.ts`（最近 15 分钟 / 1 小时 / 24 小时，`applyLogTimePreset` 保留精确模型并去掉 `calendar_tz`，`activeLogTimePreset` 识别无日历时区的等跨度窗口）；`LogsPage` 工具栏新增按钮组，`aria-pressed` 反映活动预设。
- 深链按 ID 读取：`open=<id>` 不在已加载窗口（或已被筛选排除）且首屏加载完成后，`LogsPage` 调用 `GET /api/logs/:id` 并把完整详情以 `.logs-linked-request` 置顶显示，可收起、忽略或按 `Esc` 关闭，失败可重试；请求进入窗口后仍展开表格行。
- 未保存草稿保护：新增 `useUnsavedChangesGuard`（草稿未保存时注册 `beforeunload` 确认），`useDocumentTitle` 在标题前加“● 未保存 · ”，`useStudioPageModels` 返回 `hasPendingChanges` 并由 `StudioApp` 接线。
- 验证：隔离副本完整 `npm run check` 通过：503 个测试文件、7,161 项通过、1 项既有私有抓包 fixture 跳过，`check:diff`、`lint:style`、`typecheck:strict` 与构建通过。隔离预览 `http://127.0.0.1:63122`（合成数据）验证：日志详情“复制 cURL”复制出 `curl -sS -X POST 'http://127.0.0.1:63122/v1/responses'`；“最近 1 小时”写入恰好 1 小时跨度的 `from`/`to` 并保持 `open`、按钮进入 pressed、显示下钻筛选与“限定时间与模型 ×”；`#logs?q=zzz-no-match&open=<id>` 在筛选排除目标时置顶显示“链接指向的请求”并可收起清除 `open`；配置页修改草稿后标题变为“● 未保存 · 配置 · CompactGate”并随导航保持；本会话未写入根 `dist/` 或向 7865 发信号，根服务保持 PID 15001、根 `dist/` 指纹 `a0eb9776…`、`/api/health` 200；未部署、未切换现有服务；已按用户要求更新文档并提交推送。真实上游、生产负载与屏幕阅读器未实测。

## 2026-12-27 · 设计深化第六轮：日志路由试算、分析视图深链、快捷键帮助与协议请求转换拆分

在 98f95cf 基础上继续按用户“设计可以比现在优秀 100 倍，大刀阔斧调整，不限前后端”的授权深化，保持既有行为、配置格式与管理 API 兼容。详见本地报告 `docs/2026-12-27-studio-2-round6.md`。

- 日志 → 路由试算：`previewInputFromLog` 由日志条目的 `method`/`path`/`incoming_request_body` 生成试算预填（GET 保留、其余按 POST，headers 重置为 `{}`）；`LogDetailPanel` 新增“路由试算”按钮，`LogsPage`/`LogMobileCard` 透传，`StudioPageOutlet` 预填并清空旧结果后导航到路由页。
- 分析视图深链：新增 `src/ui/analytics/analytics-url.ts`，仪表盘与用量页偏好编码进 `#analytics?…` / `#usage?…`（默认值不写入、非法值忽略），`StudioPageOutlet` 挂载恢复、页面打开时 `replaceState` 同步。
- 键盘快捷键帮助：新增 `KeyboardHelpDialog`，`?` 或命令面板“查看键盘快捷键”打开；`isEditableTarget` 移到 `studio-commands.ts` 共用；日志页键盘导航在模态对话框打开时让出按键。
- 协议请求转换收口：`protocol-conversion-requests-anthropic.ts`（853 行）拆为 `protocol-conversion-requests-to-anthropic.ts`（376 行）、`protocol-conversion-requests-from-anthropic.ts`（501 行）与 14 行 facade，既有导入路径不变；新增边界规则。
- 验证：隔离副本完整 `npm run check` 通过：499 个测试文件、7,150 项通过、1 项既有私有抓包 fixture 跳过，`check:diff`、`lint:style`、`typecheck:strict` 与构建通过。隔离预览 `http://127.0.0.1:60247`（合成数据）验证路由试算跳转、分析视图深链与快捷键帮助；本会话未写入根 `dist/` 或向 7865 发信号，根服务保持 PID 15001、根 `dist/` 指纹 `a0eb9776…`、`/api/health` 200；未部署、未切换现有服务；已按用户要求更新文档并提交推送。真实上游、生产负载与屏幕阅读器未实测。

## 2026-12-27 · 设计深化第五轮：耗时分布条、请求深链与日志迁移收口

在 87b8dd7 基础上继续按用户“设计可以比现在优秀 100 倍，大刀阔斧调整，不限前后端”的授权深化，保持既有行为、配置格式与管理 API 兼容。详见本地报告 `docs/2026-12-27-studio-2-round5.md`。

- 耗时分布：新增 `src/ui/logs/log-timing.ts`（`buildTimingSegments` 按 `decision_trace` 事件把 `duration_ms` 切成“读取与准备 / 上游 / 结算”三段，省略零时长段，无轨迹返回 null）与 `LogTimingBar.tsx`（比例条、首响应标记、图例、`role="img"` 描述）；`LogDetailPanel` 在摘要条下方显示，旧记录不显示。
- 请求深链：`log-filter-url.ts` 新增 `readOpenLogIdFromHash`、`withOpenLogIdHash`、`writeOpenLogIdToHash`，筛选同步保留 `open`；`LogsPage` 从 `open=` 恢复展开、切换展开/收起时 `replaceState` 同步；日志详情新增“复制链接”；总览“最近请求”详情新增“在日志中打开”（清空筛选并写入 `open`）。
- 日志迁移收口：`logger.ts` 1,088 → 874 行，schema 迁移、facet 重建与 `response_model`/来源回填抽取为 `src/server/logger-migrations.ts`（237 行，`migratePersistedSchema`/`ensureFacetSummary`/`backfillResponseModels`/`backfillResponseModelSources`）；`STORED_BODIES_SQL` 移入 `logger-schema.ts`；新增边界规则。
- 验证：隔离副本完整 `npm run check` 通过：496 个测试文件、7,139 项通过、1 项既有私有抓包 fixture 跳过，`check:diff`、`lint:style`、`typecheck:strict` 与构建通过。隔离预览 `http://127.0.0.1:55551`（合成数据）验证耗时分布条、展开写入 `open`、`#logs?open=` 自动展开与总览“在日志中打开”；本会话未写入根 `dist/` 或向 7865 发信号，根服务保持 PID 15001、根 `dist/` 指纹 `a0eb9776…`、`/api/health` 200；未部署、未切换现有服务；已按用户要求更新文档并提交推送。真实上游、生产负载与屏幕阅读器未实测。

## 2026-12-27 · 设计深化第四轮：在途请求实时推送、日志筛选深链与上游客户端分层

在 8227f28 基础上继续按用户“设计可以比现在优秀 100 倍，大刀阔斧调整，不限前后端”的授权深化，保持既有行为、配置格式与管理 API 兼容（`/api/live` 保留）。详见本地报告 `docs/2026-12-27-studio-2-round4.md`。

- 实时在途推送：`LiveRequestTracker` 继承 `EventTarget`，在进入、实际改变字段的注解与结束时派发 `change`；`StudioEventBroadcaster` 新增 `broadcastLive` 与 `live` 事件（`StudioLiveEvent`），`/api/events` 订阅时在 `snapshot` 后立即发送当前在途快照；`createCompactGateServer` 将 tracker 变更接到广播。总览“在途请求”面板改为订阅 `live` 事件实时更新、每秒在本地推进已耗时，EventSource 不可用或中断时回退 2 秒轮询 `/api/live`，重连后切回实时。
- 日志筛选深链：新增 `src/ui/logs/log-filter-url.ts`，把通道、状态、上游、搜索与下钻（`from`/`to`/`tz`/`model`，未识别模型 `model_none=1`）编码进 `#logs?…` / `#samples?…`；`useLogFeed` 挂载时恢复、筛选变化时用 `replaceState` 同步；`routing.ts` 的页面识别忽略 hash 查询串，非日志页面不写 hash。
- 上游客户端分层：`upstream-client.ts`（1,011 行）拆为 `upstream-client-shared.ts`（323 行）、`upstream-client-buffered.ts`（595 行）、`upstream-client-stream.ts`（128 行）与 barrel（19 行），既有导入路径与导出集合不变；新增三条边界规则。
- 验证：隔离副本完整 `npm run check` 通过：494 个测试文件、7,130 项通过、1 项既有私有抓包 fixture 跳过，`check:diff`、`lint:style`、`typecheck:strict` 与构建通过。隔离预览 `http://127.0.0.1:63082`（合成数据）验证实时在途推送与本地计时、日志筛选深链（恢复/筛同上游写回/清除）；本会话未写入根 `dist/` 或向 7865 发信号，根服务保持 PID 15001、根 `dist/` 指纹 `a0eb9776…`、`/api/health` 200；未部署、未切换现有服务；已按用户要求更新文档并提交推送。真实上游、生产负载与屏幕阅读器未实测。

## 2026-12-27 · 设计深化第三轮：在途阶段、抓包状态收口与请求检查器

在 6c5b6cd 基础上继续按用户“设计可以比现在优秀 100 倍，大刀阔斧调整，不限前后端”的授权深化，保持既有行为、配置格式与管理 API 兼容。详见本地报告 `docs/2026-12-27-studio-2-round3.md`。

- 在途生命周期：`LiveRequestEntry` 增加 `phase`（`reading`/`preparing`/`upstream`/`settling`）与 `attempt`；OpenAI 主/压缩与 Claude 路径在分类/计划、上游尝试、结果落地后标注阶段（压缩缓存命中与 Claude host 短路同样标记）；`GET /api/live` 与总览“在途请求”面板显示阶段标签与“第 N 次尝试”。
- 存储与场景收口：`RequestLogger` 的抓包状态方法（含 `reconcileInterruptedCaptures`）抽取为 `src/server/logger-capture-state.ts` 的 `CaptureStateLogStore`，`logger.ts` 1,179 → 1,088 行；`claude-models.ts` 的场景检测与请求路由移到 `src/server/claude-scene.ts`（206 行），`claude-models.ts` 保留 434 行并重新导出既有名称；新增两条边界规则。
- Studio：日志详情新增请求摘要条（总耗时/首响应/Token/缓存命中/生成速度）与“筛同上游”快捷筛选（桌面与移动，写入现有 Host 筛选）；健康页新增“存储与客户端”区（日志库持久化、Codex 客户端、客户端身份解析）。
- 验证：隔离副本完整 `npm run check` 通过：493 个测试文件、7,119 项通过、1 项既有私有抓包 fixture 跳过，`check:diff`、`lint:style`、`typecheck:strict` 与构建通过。隔离预览 `http://127.0.0.1:55364`（合成数据）验证在途阶段、日志摘要条与筛同上游、健康页运行时区；本会话未写入根 `dist/` 或向 7865 发信号，期间用户执行 `npm restart`（21:14:28），于 21:14:37–41 以 `6c5b6cd` 重建根 `dist/` 并 kickstart 服务（PID 12204 → 15001），此后根 `dist/` 指纹保持 `a0eb9776…`、`/api/health` 返回 200；未部署、未切换现有服务；已按用户要求更新文档并提交推送。真实上游、生产负载与屏幕阅读器未实测。

## 2026-12-27 · 设计深化第二轮：在途请求、代理管道分层与日志键盘导航

在 9b366b8 基础上继续按用户“设计可以比现在优秀 100 倍，大刀阔斧调整，不限前后端”的授权深化，保持既有行为、配置格式与管理 API 兼容。详见本地报告 `docs/2026-12-27-studio-2-round2.md`。

- 在途请求：新增 `src/server/live-requests.ts` 的 `LiveRequestTracker`（64 条上限，超出淘汰最早条目；只存标识、方法、路径、路由、档案与上游 Host）；`ServerRuntime` 增加 `liveRequests`，OpenAI 主/压缩路径与 Claude 路径在入口登记、在路由/计划确定后补充注解、在 `finally` 移除；新增 `GET /api/live` 返回快照（含 `elapsed_ms`），不写日志、不入 SQLite、不进入 SSE snapshot。
- Studio 总览：“在途请求”面板在文档可见时每 2 秒轮询 `/api/live`，显示正在处理的请求与已耗时，加载、空闲与失败均有明确状态；页面隐藏时暂停，卸载时清理计时器与在途请求。
- 代理管道再分层：`openai-proxy.ts`（1,369 行）拆为入口（88 行）、`openai-proxy-shared.ts`、`openai-proxy-primary.ts`、`openai-proxy-compact.ts`；`api-runtime-routes.ts`（564 行）拆为调度器、`api-log-routes.ts` 与 `api-model-routes.ts`。既有导出与分发顺序不变；新增边界规则固定入口/共享层/流程模块与调度器/域处理器关系，全仓模块图仍无环。
- 日志键盘导航：日志页 `J`/`K` 在可见请求行之间移动焦点（首尾不循环），`Enter`/空格展开、`Esc` 收起并回到触发行，`/` 聚焦搜索框；输入控件内按键不受影响，提示文案同步更新。
- 验证：隔离副本完整 `npm run check` 通过：491 个测试文件、7,113 项通过、1 项既有私有抓包 fixture 跳过，`check:diff`、`lint:style`、`typecheck:strict` 与构建通过。隔离预览在全新空闲端口 `http://127.0.0.1:52726` 使用合成数据验证在途请求面板、日志键盘与既有页面；根服务 PID 12204 / `127.0.0.1:7865` 与根 `dist/` 指纹未变；未部署；已按用户要求更新文档并提交推送。真实上游、生产负载与屏幕阅读器未实测。

## 2026-12-27 · Studio 2.0 设计重构

按用户“设计可以比现在优秀 100 倍，大刀阔斧调整，不限前后端”的授权，在保留既有行为、配置格式、管理 API 与全部回归的前提下重构运行时、协议层、可解释性与 Studio。详见本地报告 `docs/2026-12-27-studio-2-redesign.md`。

- 运行时组合根：新增 `src/server/server-runtime.ts`（`ServerRuntime` 统一持有九个服务、统一快照构造/广播）；`proxyOpenAiRequest`/`proxyClaudeRequest`/`handleConfigApi`/`handleRuntimeApi` 改为接收 runtime；`openai-proxy.ts` 以 `OpenAiRequestScope` 归组每请求状态。`http.ts` 拆为 `server-lifecycle.ts`（构造、资源所有权、排空、shutdown）与 `request-router.ts`（跨站校验、顶层分发），`http.ts` 保留原有导出路径。
- 依赖环：`http-utils.ts` 改从 `config-internals.ts` 取 `ConfigError`；`OAuthAccountStatus` 移入 `shared/types.ts` 并由 `shared/oauth.ts` 重新导出。全仓源码模块图无环，新增 `test/architecture-boundaries.test.ts` 的无环校验与四条边界规则（协议方向模块不得导入公共 barrel、共享层位于方向模块之下、`decision-trace.ts` 保持叶子）。
- 协议层拆分：`protocol-stream.ts`（2,106 行）拆为 `protocol-stream-shared.ts`、`protocol-stream-anthropic.ts`、`protocol-stream-responses-to-anthropic.ts`、`protocol-stream-chat.ts` 与 barrel；`protocol-conversion.ts`（2,006 行）拆为 `protocol-conversion-shared.ts`、`protocol-conversion-requests-anthropic.ts`、`protocol-conversion-requests-chat.ts`、`protocol-conversion-responses.ts` 与 barrel。导出集合逐项比对一致，仅移动代码。
- 请求决策时间线：新增 `decision-trace.ts`（64 条上限、超限从中间省略并累计 `dropped_events`、detail 仅原始类型并截断、`sk-`/`Bearer`/`api_key=` 等模式脱敏、容错读取）；`request_logs` 新增可空 `decision_trace` 列（启动迁移，旧行 `null`），经现有 recovery UPDATE 写入；OpenAI 主路径、压缩路径与 Claude 路径记录路由、档案/密钥选择、协议转换、上游尝试、状态恢复与结果；日志列表与详情 API 返回该字段。
- 选择原因：`PrimaryFailoverState.preview` 返回 `forced_profile` / `fixed_active` / `sticky` / `priority` / `recovering` / `empty`（显式档案为 `explicit_profile`）；Claude 密钥池返回 `rotation_opt_out` / `session_pin` / `priority_fill` / `priority_spread` / `recovering`，且保留预约对象身份；`/api/test-route` 返回 `profile_selection_reason` 并在试算面板显示。
- Studio 2.0：新增语义令牌与样式细化（并入既有归属文件：tokens/layout/primitives/dashboard/logs/health/motion/responsive，`lint:style` 通过）；命令面板（⌘K / Ctrl+K：页面跳转、配置页签、刷新健康/日志、主题三态、导出配置、复制端点、焦点圈闭与复制反馈，侧栏提示按平台显示）；日志详情“决策时间线”（阶段色点、耗时、字段展开、失败态、空状态）与“复制诊断摘要”（显式白名单 JSON，不含正文/请求头/UA/凭据标签/抓包路径/上游自由文本错误）；总览“实时脉搏”（最近 30 分钟每分钟柱与错误占比）；路由试算显示档案选择原因。
- 存储边界：`RequestLogger` 的 provider-state 绑定与恢复证据方法抽取为 `logger-provider-state.ts`（`ProviderStateLogStore`），`logger.ts` 由 1,317 行降至 1,179 行，持久化失败仍走同一 recorder。
- 验证：隔离副本完整 `npm run check` 通过：488 个测试文件、7,106 项通过、1 项既有私有抓包 fixture 跳过，`check:diff`、`lint:style`、`typecheck:strict` 与构建通过。隔离预览 `scripts/isolated-e2e.mjs --keep-alive` 在新空闲端口 `http://127.0.0.1:49258` 用合成数据运行，注入合成请求验证 502 决策轨迹、诊断摘要复制、命令面板扩展与界面渲染；亮色、暗色与 390px 窄屏截图通过。根服务 PID 12204 / `127.0.0.1:7865` 与根 `dist/` 指纹未变；未部署，本轮已按用户要求更新文档并提交推送（工作区既有第 17 轮修改随本轮一并提交）。真实上游、生产负载与屏幕阅读器未实测。


## 2026-12-15 · 第16轮：交叉复核

基于第15轮已通过完整检查的同一份代码，复核身份写队列、协议失败交付、关停排空和静态文件生命周期。用构建产物验证：写入失败后在下一次写入排队期间关闭，排队操作与 `flush()` 均保留同一原始错误；普通和压缩转换的 14 组成功、失败及带类型错误输入符合预期。

在同一合成预览中，320px 宽度下验证 3 条直达或兼容路径、8 个导航入口；13 个资源的 GET 实际长度与 HEAD 声明一致，缓存策略一致。临时预览已关闭。其余路径沿用第15轮门禁和分域审查证据，未重新逐行审查全部代码。

未发现需要继续修改的已确认问题。本轮仅更新记录，src 仍为 56865 行、52101 非空行、2141763 字节。未找到在保留现有功能和校验的同时逐轮减半的办法。未验证真实厂商、生产负载或其他浏览器；历史静态超时与 SQLite 回收偶发超时的现场原因仍未确认。

## 2026-12-15 · 第15轮：失败交付与写入确认

- 修正 Anthropic JSON 在 HTTP 200 下显式返回 `failed` 或 `incomplete`、却没有 `error` 时的假成功。普通 Responses、Remote V1 和 V2 都返回错误，不交付部分回答或可重放摘要。保留 HTTP 状态、真实错误类型和诊断，不把消息信封的 `message` 当错误码。
- 身份状态落盘失败后，空更新、过期版本刷新和关停跳过的写入不再清除错误。成功写入后才恢复；即时显示和排队写入复用同一份 UA 观察记录。
- 静态资源超时新增资源相对路径、打开或首读阶段和等待时间诊断，不记录查询串或认证头。仍是 5 秒、503、禁止缓存。隔离实验能用异步文件操作排队复现同样症状，不能据此判定历史现场的根因。

隔离 `npm run check` 通过：483 个文件，7074 项通过、1 项跳过。7 项合成 HTTP 检查、Chromium 的 12 个页面/子页 × 两种宽度 × 两种主题，以及草稿跨页保留与恢复原值检查通过。未切换线上服务。src 仍为 56865 行（52101 非空行，2141763 字节），本轮净变化 0 行、+193 字节，未达到减半目标。

## 2026-12-09 · 第14轮：累计审查修复交付

交付此前已完成的存储、协议、状态和 Studio 修复。SQLite 在线回收改为分批增量推进；旧库首次转换、磁盘空间与仍可能阻塞的同步阶段见 README。抓包索引登记失败保留明确失败和健康诊断。协议转换保留工具顺序、稀疏用量及错误语义，取消的原生 Remote V1 压缩结果不再进入成功缓存。配置提交后独立同步运行时消费者，OAuth 监听启动期间取消能够结束等待。极端计量原值保留在库，无法精确表示的单条公开值为未知，累计超界明确报错。

Studio 修复窄屏/放大文字下的导航、确认弹窗错误布局、OAuth 焦点和异步状态归属；减少重复的表单与计量推导，保留已有操作与错误反馈。精简采用共享所有者，未删功能、兼容路径或必要校验。

交付输入与隔离验收副本逐文件一致：完整 `npm run check` 通过，483 个测试文件、7059 项通过、1 项既有私有 fixture 缺失跳过；7 项合成 HTTP 和100组 Chromium 页面/交互检查通过。真实上游、生产数据、其他浏览器/读屏与长期极限负载未实测。历史 SQLite 回收测试的偶发超时尚未定位，不能因本次通过宣称已修。

此前自主审查基线的 src 为57098行，交付为56865行，净减233行（0.408%）；本轮只同步文档与交付，src变化0行，未达到每轮减半目标。提交推送不代表部署；本轮未切换现有服务或覆盖根dist。
