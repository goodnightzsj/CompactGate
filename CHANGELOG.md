## 2027-01-01 · 页面分块预热与已加载页同步渲染（Round 185）

新开页面后首次点击任意按需加载页面，即使分块已缓存也会先闪现「正在加载页面…」并约 310ms 后才渲染（`React.lazy` 首次挂载必挂起、React 约 300ms 后重试），第二次访问仅 9–16ms；侧栏悬停预热只导入模块，未把已解析组件交给懒加载包装器。

- `src/ui/app/studio-page-chunks.ts`（+67 / −18，33 → 82 行）：新增 `preloadablePage(load, pick)`——保留 `React.lazy` 冷路径，`preload()` 保存解析出的组件，已加载时 `Page` 直接 `createElement` 同步渲染；`preloadStudioPage` 改调页面 `preload()`；新增 `preloadStudioPagesWhenIdle()`（`requestIdleCallback` 超时 2000ms，退回 200ms 定时器，返回取消函数）。
- `src/ui/app/StudioApp.tsx`（+3，143 → 146 行）：挂载时 `useEffect(() => preloadStudioPagesWhenIdle(), [])`。
- 新增 `test/ui-page-preload.test.ts`（47 行）与 `test/ui-page-preload-render.test.tsx`（50 行）：空闲调度/取消与七页加载、回退定时器、冷渲染与预热后同步渲染（不插入回退节点）。
- 实测（Playwright，隔离预览）：日志页首次点击 310ms → 12ms、仪表盘 514ms → 23ms，均无回退闪现；2 个新测试文件 4 用例通过。

## 2027-01-01 · 启动时预热日志读 worker（Round 184）

两个日志读 worker（统计与筛选分页）都在首次请求时才惰性启动，启动开销（线程 + 模块加载 + 只读连接）落在用户第一次打开仪表盘或首次筛选日志上：tsx 实测首读 180.8ms / 167.1ms，worker 就绪后仅 13.4ms / 5.2ms。

- `src/server/log-stats-reader.ts`（+12 / −0，213 → 225 行）：新增 `prewarm()`（未关闭且无 worker 时启动，不 ref、幂等、同步失败静默，下一次真实请求照常报错）。
- `src/server/logger.ts`（+10 / −0，926 → 936 行）：新增 `prewarmReadWorkers()`，创建两个 reader 并各预热一次。
- `src/server/main.ts`（+3 / −0，133 → 136 行）：服务创建后调用 `logger.prewarmReadWorkers()`。
- `test/log-stats-reader.test.ts`（+18，1149 → 1167 行）：新增预热后读取与关闭用例、缺失数据库预热后仍正确报错用例。
- `test/isolated-e2e.test.ts`（1 行）：`execFile` 超时预算 120s → 180s（全量并行负载下曾撞 120s 超时，单跑 32.3s 通过）。
- 实测：首读统计 180.8ms → 27.0ms，首次筛选分页 167.1ms → 5.5ms；2 个相关测试文件 44 用例通过。

## 2027-01-01 · 日志读请求分道：统计与筛选分页各用独立 worker（Round 183）

统计快照与带筛选日志分页共用同一个 `LogStatsReader`（单 worker、单队列、8 项 `LogReadCache`）：12 万行实测统计运行中到达的 search 分页由 90ms 拖到 772ms，且 8 次不同分页筛选即可把统计缓存挤出（再读 583ms 重算）。

- `src/server/log-stats-reader.ts`（+14 / −7，206 → 213 行）：新增 `hold()`——等待活动查询后把队列保持空闲直到 release（`held` 守卫）；删除已被取代的 `runMaintenance`（`hold` 复用同一维护队列，多次 hold 按顺序互斥）。
- `src/server/logger.ts`（+26 / −6，906 → 926 行）：新增 `pageReader` 独立实例（独立 worker 线程、只读连接与缓存），`pageAsync` 筛选路径改用它；存储维护改经 `pauseReadWorkers` 按固定顺序 hold 两个 reader 后执行主线程写操作；`requestStoragePrune` 用 `hasReadWorkers()` 判断；关闭时同时关闭两个 reader。
- `test/log-stats-reader.test.ts`（+15，1134 → 1149 行）：新增 12 万行用例断言长统计查询运行中带 search 的分页先于统计返回；对改动前代码稳定失败。
- 实测：分页 772ms → 96ms（统计运行中）；10 次不同分页筛选后重读统计 583.1ms → 0.3ms；5 个相关测试文件 132 用例通过。

## 2027-01-01 · 日志状态分桶表达式收敛到单一定义（Round 182）

`CASE WHEN ${LOG_STANDALONE_ERROR_SQL} THEN 'error' ELSE 'normal' END` 在 `logger-schema.ts`（触发器 NEW./OLD. 与 `LOG_FACET_REBUILD_SQL` 的 SELECT/GROUP BY）与 `logger-page.ts`（两个物化 CTE）共五处逐字复制；分桶键决定持久化 `request_log_facets` 计数与日志页状态分面。

- `src/server/logger-helpers.ts`（+7 / −0，716 → 723 行）：新增导出 `logStatusSql(columnPrefix = "")` 与 `LOG_STATUS_SQL = logStatusSql()`。
- `src/server/logger-schema.ts`（+6 / −6，290 → 290 行）：触发器改调 `logStatusSql("NEW.")` / `logStatusSql("OLD.")`；`LOG_FACET_REBUILD_SQL` 的 SELECT 与 GROUP BY 改用 `LOG_STATUS_SQL AS log_status`（GROUP BY 引用输出别名，只保留一处表达式）。
- `src/server/logger-page.ts`（+3 / −3，258 → 258 行）：`matching` / `model_matching` 两个 CTE 的状态列改用 `LOG_STATUS_SQL`。
- 行为不变：内存库实测触发器计数与重建结果逐行一致；4 个日志测试文件 131 用例通过。

## 2027-01-01 · 统计指标投影与有效样本谓词收敛到单一定义（Round 181）

`metricRowsSql` 与 `analyticsRowsSql` 重复定义 4 个指标 CASE 表达式（时长/首 token 有效性、`is_error`、`usage_observed`）；「非负有效时长」「非负有效首 token」谓词在 `logger-helpers.ts`、`logger-analytics-percentiles.ts` 与 `logger-analytics-sql.ts` 三处、五种写法并存。

- `src/server/logger-helpers.ts`（+7 / −2，711 → 716 行）：新增导出 `LOG_VALID_DURATION_SQL` 与 `LOG_VALID_FIRST_TOKEN_SQL`；`LOG_POST_FIRST_TOKEN_MS_SQL` 改为引用它们（生成 SQL 文本逐字节不变）。
- `src/server/logger-analytics-sql.ts`（+23 / −28，448 → 443 行）：新增 `METRIC_PROJECTION_SQL`（12 个指标列的唯一投影定义），`analyticsRowsSql` 与 `metricRowsSql` 均改为插值该常量。
- `src/server/logger-analytics-percentiles.ts`（+8 / −9，250 → 249 行）：删除本地 `VALID_DURATION_SQL` / `VALID_FIRST_TOKEN_SQL`，改用 `logger-helpers.js` 的共享常量。
- 行为不变：`analyticsRowsSql` / `statsSnapshotSql` / `LOG_POST_FIRST_TOKEN_MS_SQL` 生成 SQL 逐字节一致，`metricRowsSql` / `overviewWindowsSql` / `summaryMetricSql` 仅多一行 SQL 注释；43 组统计选项差分 ALL MATCH，3 个统计测试文件 58 用例通过。

## 2027-01-01 · 日志筛选重置与下钻收敛到筛选状态所有者（Round 180）

日志筛选状态由 `useLogFeed` 持有，但重置全部筛选（逐字段 23 个 setter）、应用下钻补丁（解构 22 个字段再逐个写回）与按错误/通道/搜索/样本组重置后设置单项都写在 `useStudioPageModels.ts`，筛选维度或默认值变化要跨文件同步。

- `src/ui/logs/log-filter-url.ts`（+27 / −4，211 → 234 行）：内部默认值改名为导出 `DEFAULT_LOG_FILTERS`；新增导出 `logFilterStateFromDrilldown(target: LogDrilldownTarget): LogFilterState`——22 个可选筛选字段解构后带默认值回填 `route`/`status`/`host`/`search`，`profileId` 映射自 `profile_id`，其余字段（from/to/calendar_tz/model）成为 `drilldown`。
- `src/ui/hooks/useLogFeed.ts`（+8 / −2，715 → 721 行）：初始筛选回退改用 `{ ...DEFAULT_LOG_FILTERS }`（移除 `ALL_HOSTS_FILTER` 导入）；新增并导出 `resetFilters()`（`applyLogView(DEFAULT_LOG_FILTERS)`）。
- `src/ui/app/useStudioPageModels.ts`（+21 / −97，435 → 359 行）：删除本地 `resetLogFilters` 与逐 setter 写回；`onLogDrilldown` 改为 `applyLogView(logFilterStateFromDrilldown(target))`；`onLogErrorFilter` / `onLogRouteFilter` / `onLogSearch` / `onSearchRecoveryLogs` 改为 `applyLogView({ ...DEFAULT_LOG_FILTERS, 单项 })`；`onLogOpen` 使用 `resetFilters()`；`onLogSampleFilter` 的 switch 改为构造 `Partial<LogFilterState>` 补丁后一次应用。
- 行为不变：各入口最终筛选状态与旧 setter 序列一致；21 个 UI 测试文件 270 用例通过。

## 2027-01-01 · 详情查看器共享按需加载生命周期（Round 179）

`LogCaptureViewer.tsx` 与 `LogStoredBodyViewer.tsx` 各自复制了一份相同的按需加载机制（`pending` AbortController、卸载中止、`restoreFocus`、loading/成功/失败/迟到响应丢弃与 finally 清理）。

- 新增 `src/ui/logs/useViewerLoad.ts`（37 行）：`useViewerLoad<T>({ onStart, onLoaded, onError })` 返回 `{ pending, restoreFocus, load }`；`load(trigger, request)` 统一中止上一次请求、在成功/失败回调前记录触发按钮是否仍持有焦点、按 aborted 丢弃迟到响应并在 finally 清理 pending。
- `src/ui/logs/LogStoredBodyViewer.tsx`（−10，172 → 162 行）与 `src/ui/logs/LogCaptureViewer.tsx`（−9，379 → 370 行）：改用共享 hook；捕获查看器保留 202/404/410 状态映射与 `capture_status` 变化时的 `useLayoutEffect` 中止/重置，`useViewerFocusRestore` 不变。
- 行为不变：请求时机、abort 顺序、焦点恢复条件、迟到响应丢弃与错误状态映射与旧实现一致；5 个相关测试文件 95 用例通过。

## 2027-01-01 · 共享日志下钻目标类型（Round 178）

分析页下钻到日志页的「时间范围 + 可选精确筛选补丁」类型在 `StudioPageOutlet.tsx`（本地 `LogDrilldownTarget`）、`AnalyticsDashboardPage.tsx` 与 `UsageAnalyticsPage.tsx`（`onOpenLogs` 内联展开）三处重复定义，新增筛选维度时容易漏改。

- `src/shared/types-logs.ts`（+29，681 → 710 行）：导入 `LogSearchRecoveryFilter`，在 `LogDrilldownFilter` 后新增导出类型 `LogDrilldownTarget`（`LogDrilldownFilter & { host?, search?, keyName?, outcome?, resultCategory?, endpoint?, statusCode?, errorSummary?, min/maxDurationMs?, min/maxFirstTokenMs?, min/maxPostFirstTokenMs?, min/maxGenerationTps?, searchRecovery?, scene?, route?, profile_id?, status? }`），注释说明省略字段在日志页重置为默认值、字段集合对应日志页全部筛选维度。
- `src/ui/app/StudioPageOutlet.tsx`（−25，215 → 190 行）：删除本地类型定义，改为导入共享 `LogDrilldownTarget`。
- `src/ui/analytics/AnalyticsDashboardPage.tsx`、`src/ui/analytics/UsageAnalyticsPage.tsx`（行数不变）：`onOpenLogs: (filter: LogDrilldownTarget) => void`，删除仅用于内联类型的导入。
- 行为不变：运行时下钻处理器（`useStudioPageModels.ts` 的字段解构与 `logFeed.set*` 调用）未改动；20 个 UI 测试文件 248 用例通过。

## 2027-01-01 · 摘要比较路径改用仅范围百分位扫描（Round 177）

`readSummary` 在未传入预计算百分位时（`compare=previous` 的上一周期摘要、概览近 5 分钟摘要）调用 `readSnapshotPercentiles(..., null, false)` 只取 `.range`，却仍读取 `hour` 列、构造小时键并分组小时桶（10 万行实测 77.4ms，仅范围扫描 53.5ms）。

- `src/server/logger-analytics-percentiles.ts`（+39 / −7，218 → 250 行）：抽出 `SAMPLE_COLUMNS_SQL`（4 个样本列表达式）供 `percentileScanSql` 与新增 `percentileRangeSql` 共用；新增导出 `readRangePercentiles(db, from, to, filter): PercentileSet`——只选 4 个样本列、`setReturnArrays(true)` 读数组行、经既有 `percentileSet` 计算 P50/P95/samples。
- `src/server/logger-analytics.ts`（+4 / −2，830 → 832 行）：`readSummary` 兜底改为 `readRangePercentiles(db, options.from, options.to, filter)`；`readSnapshotPercentiles` 的 `includeDimensions=false` 路径继续供 usage 视图快照使用。
- 行为不变：范围分位数与空样本形状一致；43 组选项（含新增 `includeOverview: true` + `compare=previous` 概览用例）与 Round 176 实现逐字段一致。
- 性能（10 万行，同进程交替 A/B）：仅范围扫描 77.4ms → 53.5ms；上一周期含 ~10 万行且 `compare=previous` 的 `readLogStats` 中位 263.4ms → 237.9ms（约 −9.7%）。

## 2027-01-01 · 最慢请求列表并入统计快照扫描（Round 176）

完整统计快照除主快照语句外还单独执行 `slowestListsSql`：先把范围内全部日志投影成 11 列窄 CTE（约 62ms / 10 万行）再跑 4 个 top-5 分支（约 16ms），而主快照的 `analytics_rows` 已物化同样的行并包含除 `request_id` 外的全部列。

- `src/server/logger-analytics-sql.ts`（+43 / −53，458 → 448 行）：`analyticsRowsSql` 恢复 `request_id` 列；`statsSnapshotSql` 的 UNION 形状扩为 5 个 key 列（各分支补一个 `NULL`）；删除 `slowestListsSql` 与独立窄投影 CTE，新增 `slowestBranchesSql()` 在非 usage 块末尾追加 4 个 `slowest_<kind>` 分支（内层 `ORDER BY <metric> <direction>, time DESC, request_id LIMIT 5` + 外层 `ROW_NUMBER()` 生成 `position`）；行文本字段放入 key 列（request_id / time / route / endpoint / response_model），数值字段放入指标位置（position / status / is_error / duration_ms / first_token_ms / generation_tps）。
- `src/server/logger-analytics.ts`（+37 / −25，818 → 830 行）：`readSlowestLists(rows)` 改为从快照行按 `slowest_*` 维度解析（`SLOWEST_DIMENSIONS`），`readSlowestRow` 从 key 列与指标位置读取；删除 `slowestKind` 与 `slowestListsSql` 导入；`readFiniteNumber` 接受 bigint（快照语句 `setReadBigInts(true)` 下整数列以 bigint 到达）。
- 行为不变：过滤条件、排序、Top 5 上限与输出字段与旧 `slowestListsSql` 一致，usage 视图不包含最慢分支；42 组选项（4 种日历时区 × 默认 / previous / usage / model 指定、null、空串 / 组合作用域 / profile / 短范围 / 空范围）与旧实现逐字段一致。
- 性能（10 万行 / 30 天，`calendar_tz` + `compare=previous`，同进程交替 A/B）：`readLogStats` 834.4ms → 794.7ms（约 −4.8%）。

## 2027-01-01 · 统计请求参数改为选项对象（Round 175）

`fetchLogStats` 以 10 个位置参数接收请求选项（测试不得不用 `undefined` 占位），`useLogStats` 的 options 类型又重复声明了同一组字段与注释。

- `src/ui/analytics/analytics-data.ts`（+28 / −21，682 → 689 行）：新增导出接口 `FetchLogStatsOptions<View>`（`includeOverview` / `signal` / `view` / `compare` / `route` / `scene` / `profileId` / `status` / `model`）；`fetchLogStats(range, options = {})` 改为解构选项对象，查询串编码与 `signal` 传递不变；`useLogStats` 的 options 改为 `Omit<FetchLogStatsOptions<View>, "signal"> & { transitionUpdates?: boolean; snapshot?: RefObject<AnalyticsSnapshotCache<View> | null> }`，删除重复字段与注释。
- 测试：`test/ui-analytics.test.ts`（+14 / −14）与 `test/ui-analytics-profile-filter.test.tsx`（+2 / −2）改为选项对象形式，删除全部位置占位 `undefined`；断言不变。

## 2027-01-01 · 统计百分位引擎数组行与原生排序 + 模型选项复用（Round 174）

统计快照的百分位扫描把范围内全部日志以命名对象行读入 JS（10 万行约 165ms），再按 4 个样本列 × 5 个分区做 Map 查找与比较器排序（约 130ms）；快照 SQL 在无模型筛选时还额外执行一条与 `model` 分支同分组键的 `model_option` 分支（约 17ms）。

- `src/server/logger-analytics-percentiles.ts`（+50 / −24，192 → 218 行）：`readSnapshotPercentiles` 的扫描语句启用 `statement.setReturnArrays(true)`（Node 22.16+），按列下标读取行；分区桶改为 4 元组数组并按行惰性查找一次 Map（保持旧插入顺序）；`percentilePair` 改用 `Float64Array.from(values).sort()` 原生数值排序（排名公式不变）；小时键按 `hour` 值缓存，避免每行重复拼接模板字符串。
- `src/server/logger-analytics-sql.ts`（+6 / −12，464 → 458 行）：删除 `statsSnapshotSql` 的 `model_option` 分支；`model` 分支在 `includeModelOptions`（无模型筛选）时去掉 `LIMIT 12`，返回按 `requests DESC, key1` 排序的全部模型分组。
- `src/server/logger-analytics.ts`（+9 / −6，815 → 818 行）：`model_options` 直接由 `model` 行派生（仍按 `compareModelOptions` 排序），`by_model` 取前 12 行（保留 SQLite 排序与 NULL 优先平局规则）；有模型筛选时继续走 `modelOptionsSql`。
- `package.json` / `package-lock.json`：`engines.node` 由 `>=22.15` 提升为 `>=22.16`（`setReturnArrays` 自 v22.16.0 提供）。
- 新增测试：`test/log-stats-reader.test.ts`（+27）覆盖 15 个模型下 `by_model` 为 Top 12、`model_options` 列出全部模型（含模型筛选与 usage 视图）。
- 行为不变：42 组选项（4 种日历时区含 DST 与半时区 × 默认 / `compare=previous` / usage / model 指定、null、空串 / 组合作用域 / profile 与 profile=null / 短范围 / 空范围）的 `readLogStats` 输出与旧实现逐字段一致。
- 性能（10 万行 / 30 天，`calendar_tz` + `compare=previous`，同进程交替 A/B）：`readLogStats` 中位 910.8ms → 812.4ms（约 −11%）；`readSnapshotPercentiles` 200.3ms → 129.2ms（约 −35%）；快照语句移除 `model_option` 分支 557.4ms → 538.6ms。

## 2027-01-01 · 日志页复用单一筛选条件对象（Round 173）

`LogsPage` 把 20 个筛选 props 重复拼装成三份对象（`hasActiveFilters` 长布尔表达式、`selectedFilters` 的 20 段条件展开、`exportAllQuery` 的 23 字段字面量），`useLogFeed` 又把已经成型的 `requestedQuery` 逐字段复制成新的 `query` 对象。

- `src/ui/logs/log-feed-query.ts`（+7，61 → 68 行）：新增 `hasActiveLogFilters(filters: LogFilterCriteria)`，按工具栏的 `trim()` 搜索规则结合 `OPTIONAL_FILTER_KEYS` 判断是否存在激活筛选。
- `src/ui/logs/LogsPage.tsx`（−23，1370 → 1347 行）：组件内构造一次 `criteria: LogFilterCriteria`；`hasActiveFilters` 改为 `hasActiveLogFilters(criteria)`；`selectedFilters(host)` 改为 `{ ...criteria, host }`；`exportAllQuery()` 改为 `{ ...criteria, limit: LOG_EXPORT_ALL_PAGE_SIZE, offset: 0 }`。
- `src/ui/hooks/useLogFeed.ts`（−25，740 → 715 行）：删除 `requestedQuery` 的 24 行逐字段复制，直接使用 `requestedQuery` 作为 `query`。
- 行为不变：`logFiltersToQuery`、`logPageQueryKey`、导出与保存视图比较逻辑对 `undefined` 字段的处理与旧对象一致；13 个日志相关 UI 测试文件 146 项通过。

## 2027-01-01 · 日志查询键与筛选 URL 解析去重（Round 172）

Round 171 把实时合并改为 `LogFilterCriteria` 对象后，查询层仍有两处按字段逐个枚举的重复实现：`log-feed-query.ts` 的 `isUnfilteredQuery` 与 `logPageQueryKey` 各自列出全部 19 个可选筛选字段，`log-filter-url.ts` 的 `readLogFiltersFromHash` 有 8 段相同的正整数参数解析。

- `src/ui/logs/log-feed-query.ts`（−13，74 → 61 行）：新增 `OPTIONAL_FILTER_KEYS`（按原 query key 编码顺序列出 18 个可选字段，`satisfies readonly (keyof LogFilterCriteria)[]`）；`isUnfilteredQuery` 改为 `!query.drilldown && OPTIONAL_FILTER_KEYS.every(key => query[key] === undefined)`，`logPageQueryKey` 由该列表生成同样的编码数组（`undefined` → `[]`），键字符串与旧实现逐字节一致。
- `src/ui/logs/log-filter-url.ts`（−17，228 → 211 行）：新增 `positiveIntParam(params, name)`（`/^\d+$/` + 安全整数 + `>= 1`），替换 `min/max_duration_ms`、`min/max_first_token_ms`、`min/max_post_first_token_ms`、`min/max_generation_tps` 八段重复解析；非法/零/非数字输入继续被忽略。
- 行为不变：查询键、未筛选判断与 URL 参数解析语义保持一致；`test/ui-log-feed.test.tsx`、`test/ui-log-filter-url.test.tsx`、`test/ui-log-filter-toolbar.test.tsx`、`test/log-filter-summary.test.ts`、`test/ui-stats-lifecycle.test.tsx`、`test/ui-log-live-pause.test.tsx`、`test/ui-studio-live-state.test.tsx` 7 文件 116 用例通过。

## 2027-01-01 · 实时日志合并改为筛选条件对象（Round 171）

`mergeLiveLogPage`、`replayLiveLogEvents` 与 `logEntryMatchesFilter` 以 20～26 个位置参数传递筛选条件（且 `mergeLiveLogPage` 内部把同一长参数列表重复传 5 次），调用方与测试不得不用 `undefined` 占位（测试里甚至用 18 个 `undefined` 的 `LIVE_ARGS` 数组和注释说明槽位），新增筛选维度容易错位。

- `src/ui/logs/log-utils.ts`（+39 / −106，786 → 719 行）：三个函数统一改为接收既有的 `LogFilterCriteria` 对象（`mergeLiveLogPage(previous, nextEntry, filter, operation = "insert")`、`replayLiveLogEvents(page, events, filter)`、`logEntryMatchesFilter(entry, filter)`）；各计数作用域改为 `{ ...filter, route: "all" }` / `status: "all"` / `host: ALL_HOSTS_FILTER` / `responseModel: undefined` + `drilldown.model: undefined` 的派生对象，语义与旧实现一致；`logEntryMatchesFilter` 解构字段后保持原判断顺序与注释。
- `src/ui/hooks/useLogFeed.ts`（+3 / −56，793 → 740 行）：`fetchPendingLogPage` / `fetchMoreLogPage` 直接传入 `query`，`handleLog` 改为 `mergeLiveLogPage(previous.page, payload.entry, appliedQuery, operation)`，删除两段 23 行的参数展开。
- 测试：15 个测试文件同步改为对象形式（`...LIVE_FILTER` 常量或内联条件），删除 `LIVE_ARGS` 位置占位数组与槽位注释；所有断言与场景保持不变。
- 行为不变：合并、重放、分面计数与过滤判断逻辑未改动；16 个相关测试文件 141 项通过。

## 2027-01-01 · 概览保留窗口按数据版本缓存（Round 170）

Round 169 把概览的保留全量聚合拆成独立的流式扫描后，该聚合只依赖范围筛选（`route` / `scene` / `profile_id` / `status` / `model`），与所选时间范围和当前时钟无关；但 worker 每次带 `overview=1` 的统计请求仍会重新扫描整张表计算它（10 万行约 95～150ms），切换时间范围或 60 秒空闲轮询都会重复执行。

- `src/server/logger-analytics.ts`（+22 / −9）：导出 `readOverviewRetained(db, scope)`（`summaryMetricSql` 单行聚合 + `setReadBigInts(true)`）；`readOverview` / `readLogStatsOverview` 增加可选 `retained` 参数，传入时直接复用，不再扫描。
- `src/server/log-stats-worker.ts`（+22 / −5）：带 `overview=1` 时以 `logReadCacheKey("overview-retained", scope)` 从既有 `LogReadCache` 读取/写入保留聚合（与核心快照共用 `PRAGMA data_version` 失效机制）；范围、日历时区或时钟变化不会使其失效，数据库任何提交会立即清空重算。
- `src/server/log-read-cache.ts`（+1 / −1）：`logReadCacheKey` 的 kind 增加 `"overview-retained"`。
- 新增测试：`test/log-stats-reader.test.ts` 覆盖同一范围筛选下切换时间范围仍返回正确保留聚合，以及写入后缓存失效重算。
- 行为不变：概览四个窗口的数值与旧实现一致；仅减少数据库未变化时的重复全表聚合。基准：10 万行合成数据下保留聚合单次约 95～150ms，命中缓存时该部分为 0（窗口仍按当前时钟每次重算）。

## 2027-01-01 · 概览拆分保留窗口聚合并收窄聚合投影（Round 169）

`overviewMetricsSql` 为四个窗口（近 1 分钟 / 近 5 分钟 / 今日 / 保留全量）把**整张表**的 `analyticsRowsSql`（27 列）物化成临时表，再在临时表上扫描四个分支。保留窗口覆盖全库，因此每次打开/轮询分析仪表盘都会物化全部保留行，且宽度远大于 `METRIC_SQL` 实际读取的列；在 `temp_store = MEMORY` 下这也是最大的内存占用来源。

- `src/server/logger-analytics-sql.ts`（+30 / −10，442 → 464 行）：
  - 新增 `metricRowsSql(filterSql)` 窄投影（`time` + `METRIC_SQL` 实际读取的 12 列：`is_error` / 四项时长与速率 / `usage_observed` / 六个 token 汇总），供仅需聚合的查询使用。
  - `overviewMetricsSql` 替换为 `overviewWindowsSql(filterSql)`：只保留三个滚动/今日窗口分支，不再包含 `retained` 分支。
  - `summaryMetricSql` 改用 `metricRowsSql`（不再物化完整 27 列）。
- `src/server/logger-analytics.ts`（+19 / −7，792 → 804 行）：`readOverview` 改为两条语句——保留全量经 `summaryMetricSql` 以单行流式聚合直接得出（不物化临时表）；三个窗口经 `overviewWindowsSql` 物化，范围收紧为 `[min(fiveMinutesFrom, todayFrom), max(generatedAt, to))`（滚动窗口以 `generatedAt` 为基准、`today` 以 `to` 为终点，两条边界都覆盖），分支谓词与旧实现逐字相同。两条语句均保留 `setReadBigInts(true)` 的安全整数保护。
- 行为不变：随机合成数据 + 近期/历史行场景的 7 组选项（默认 / 日历时区 / route / status / 历史范围 / model / scene+profile）概览结果与旧实现逐项一致（含历史范围下滚动窗口仍相对 `generatedAt` 的语义）。
- 性能（合成 10 万行 / 30 天，worker PRAGMA 生效，同进程交替 A/B）：旧单条宽投影概览 183 / 224ms → 新拆分 160 / 142ms（约 −25%～−30%）；`summaryMetricSql` 宽 → 窄投影 100.1ms → 90.9ms（约 −9%）；保留窗口不再产生全表物化临时表。

## 2027-01-01 · 最慢请求列表使用窄行投影并移除快照未用列（Round 168）

`slowestListsSql` 此前复用完整的 `analyticsRowsSql`（28 列，含 token 求和、usage、场景、profile、错误摘要等）物化 `analytics_rows`，但四个最慢分支只读取其中 11 列；同时 `analyticsRowsSql` 的 `request_id` 列在快照、概览、范围摘要查询中均未被使用。

- `src/server/logger-analytics-sql.ts`（+20 / −8，430 → 442 行）：
  - `analyticsRowsSql` 移除未使用的 `request_id` 列（快照、概览、`summaryMetricSql` 均不读取它）。
  - `slowestListsSql` 改为自带窄投影 CTE（`request_id` / `time` / `status` / `route` / `endpoint` / `response_model` / `is_error` / `duration_ms` / `first_token_ms` / `post_first_token_ms` / `generation_tps`），复用与 `analyticsRowsSql` 相同的有效性与派生表达式，不再计算 token 与维度列。
- 行为不变：随机 4000 行 × 11 组选项的完整快照（含四个最慢列表与平局排序）与旧实现逐项比对一致。
- 基准（合成 10 万行 / 30 天，worker PRAGMA 生效，完整统计快照 `calendar_tz` + `compare=previous`）：最慢列表语句 139.7ms → 58.9ms，快照聚合 601.8ms → 567.1ms；总中位耗时 903.5ms → 817.2ms（约 −10%）。

## 2027-01-01 · 统计 worker 连接启用内存临时表与更大页缓存（Round 167）

统计 worker 的只读 SQLite 连接此前只设置 `query_only` 与 `busy_timeout`，`temp_store` 保持默认（临时表/排序落盘），`cache_size` 为默认 2 MiB。一次统计快照会多次扫描 `request_logs`，并用物化 CTE / GROUP BY 排序，临时表文件 I/O 与重复读页成为主要开销。

- `src/server/log-stats-worker.ts`（+5，连接初始化 1 行扩为 `PRAGMA query_only = ON; PRAGMA busy_timeout = 5000; PRAGMA temp_store = MEMORY; PRAGMA cache_size = -32768`）：worker 连接的临时表与排序保留在内存（`temp_store=2`），页缓存提高到 32 MiB；只读连接上已核实两项设置生效且不写入数据库。
- 基准（合成 10 万行 / 30 天，完整统计快照 `calendar_tz` + `compare=previous`，同一时段交替测量两轮）：仅基线中位 1394 / 1188ms；仅 `temp_store=MEMORY` 983 / 958ms；仅 32 MiB 页缓存 1040 / 1012ms；两者同时启用 940 / 931ms（约 −22% ～ −25%；测试机为共享主机，绝对耗时随负载波动）。

## 2027-01-01 · 统计快照按维度裁剪聚合列（Round 166）

`statsSnapshotSql` 的 19 个 `UNION ALL` 分支此前全部计算 `METRIC_SQL` 的 14 个聚合列，但多数维度的读取方只消费其中一部分（状态/凭据/结果分类/场景/错误只读 4 列、四个直方图与 `scene_trend` 只读 2 列、端点 6 列、模型 13 列、配置 11 列）。

- `src/server/logger-analytics-sql.ts`（+83 / −30，377 → 430 行）：`METRIC_SQL` 拆为 `METRIC_COLUMNS` + `METRIC_EXPRESSIONS`，新增 `metricSql(columns)` 为每个分支只输出所需聚合，其余列填 `NULL` 保持 `UNION ALL` 14 列对齐；按读取方定义 `MODEL_METRIC_COLUMNS` / `PROFILE_METRIC_COLUMNS` / `ENDPOINT_METRIC_COLUMNS` / `BUCKET_METRIC_COLUMNS` / `COUNT_METRIC_COLUMNS`。汇总、趋势、日趋势、路由、Host、映射分支仍用完整 `METRIC_SQL`；`overviewMetricsSql`、`summaryMetricSql` 不变。
- 行为不变：各维度输出字段与旧实现一致（随机 4000 行 × 11 组选项的完整快照差分比对通过）。
- 基准（合成 10 万行 / 30 天）：快照聚合 810ms → 679ms；完整统计快照中位耗时 1164ms → 1017ms（较 Round 163 前的 3006ms 约 3 倍提速）。

## 2027-01-01 · 最慢请求列表改为有界 top-N 排序（Round 165）

`slowestListsSql` 的四个「最慢」分支此前对 `analytics_rows` 的每个有效子集整体计算 `ROW_NUMBER() OVER (ORDER BY ...)` 再按 `position <= 5` 过滤，SQLite 需要先排序全部行（10 万行基准约 393ms）。

- `src/server/logger-analytics-sql.ts`（+11 / −9，375 → 377 行）：每个分支改为在子查询内 `ORDER BY <metric> <direction>, time DESC, request_id LIMIT 5`（SQLite 有界 top-N 排序只保留 5 行），外层对至多 5 行计算 `ROW_NUMBER()` 生成 `position`，输出列与排序语义（方向、`time DESC`、`request_id ASC` 平局规则）保持不变。
- 行为不变：随机 4000 行（含重复时间戳与重复指标值的平局场景）× 11 组筛选/视图与旧实现快照逐项比对一致。
- 基准（合成 10 万行 / 30 天）：`slowestListsSql` 393ms → 155ms；完整统计快照中位耗时 1537ms → 1164ms。

## 2027-01-01 · 百分位引擎改为单次扫描 + JS 排序（Round 164）

统计快照此前执行三条独立的 SQL 百分位查询：趋势（`readTrendPercentiles`，按小时/日分区 8 个窗口分支）、模型与端点（`readDimensionPercentiles`，8 个窗口分支）、范围（`readRangePercentiles`，4 个窗口分支）。每条都重新扫描 `request_logs` 并重算 `post_first_token_ms` / `generation_tps` 表达式，20 个 `ROW_NUMBER()` 窗口排序占满统计耗时的大头；上一周期的 `readRangeSummary` 同样把指标与 4 个窗口分支合并为一条重查询。

- `src/server/logger-analytics-percentiles.ts`（−103，295 → 192 行）：删除上述四个 SQL 窗口查询及 `PERCENTILE_BASE_SQL` / `PERCENTILE_VALID_SQL` / `PERCENTILE_RANK_SQL` 常量；新增 `readSnapshotPercentiles(db, from, to, filter, calendar, includeDimensions)`：一条 SELECT 读取 `hour` / `day` /（可选）`model_key` / `endpoint_key` 与四项有效样本列，在 JS 中按 `PERCENTILE_COLUMNS` 一次分组（范围、小时、日、模型、端点），每个数组排序后按与旧 SQL 完全相同的 `floor(n * p + 0.999999)` 公式取 P50/P95，返回 `SnapshotPercentiles`（`range` / `hourly` / `daily` / `byModel` / `byEndpoint`）。
- `src/server/logger-analytics.ts`（+3，789 → 792 行）：`readStatsSnapshot` 调用一次 `readSnapshotPercentiles`（usage 视图传 `includeDimensions=false`，跳过模型/端点列与分区），趋势、`by_model`、`by_endpoint` 与 `summary` 百分位全部取自该结果；`readSummary` 新增可选 `percentiles` 参数，快照路径直接传入；上一周期与概览近 5 分钟路径改为 `readSnapshotPercentiles(..., null, false).range`，上一周期指标改回 `readSummaryMetric`。
- `src/server/logger-analytics-sql.ts`（−18，393 → 375 行）：移除仅供 `readRangeSummary` 使用的 `METRIC_COLUMN_NAMES` 导出。
- 行为变化：生成速率百分位（`generation_*_tps`）为小数时不再返回 `null`——旧引擎经 `readNullableNumber` 读取，会把非整数实数丢弃为 `null`；现在返回真实数值（如 246.8）。此外空字符串模型名在百分位分区中并入 `null` 桶（旧实现按两个 SQL 分组后互相覆盖）。其余范围、模型、端点、小时/日趋势与上一周期百分位与旧实现逐项一致（随机 5000 行 × 6 种筛选 × 11 种形状的差分比对）。
- 新增测试：`test/logger-analytics-percentiles.test.ts` 增加小数生成速率百分位用例（`summary` / `by_model` / `trend` / `daily_trend`）。
- 基准（合成 10 万行 / 30 天）：完整统计快照（`calendar_tz` + `compare=previous`）中位耗时 3006ms → 1537ms；百分位部分 675 + 786 + 193 = 1654ms → 单次扫描 103ms；上一周期摘要 687ms → 237ms。

## 2027-01-01 · 共享分面结果解析器（Round 163）

`logger-page.ts` 的筛选分面查询（`readFilteredFacets`）与无筛选分面查询（`readUnfilteredFacets`）各自内联了一份相同的 `UNION ALL` 维度行解析循环（`total` / `all_total` / `route` / `status` / `host` / `model` 与排序）。

- `src/server/logger-page.ts`（+27 / −49，280 → 258 行）：抽出 `parseFacetRows(rows)` 与 `FacetRowResult` 类型，统一解析六类维度、累加未知路由/状态桶、并在 JS 中复现 Host（`total DESC`、名称 BINARY 升序）与模型（`compareModelCounts`）排序；两个查询函数只保留 SQL 构造并调用该解析器。
- 行为不变：两条路径的分面计数、Host 与模型顺序与旧实现一致。

## 2027-01-01 · 上一周期摘要指标与百分位合并为单次扫描（Round 162）

完整统计快照带 `compare=previous`（分析仪表盘默认请求）时，`readPreviousPeriod` 对上一周期执行两条扫描：`readSummaryMetric`（物化 `analytics_rows` 聚合指标）与 `readSummary` 内的 `readRangePercentiles`（物化轻量 `base` 计算 P50/P95）。两段范围与筛选完全相同。

- `src/server/logger-analytics-sql.ts`（+18，375 → 393 行）：导出 `METRIC_COLUMN_NAMES`（`METRIC_SQL` 的 14 个列别名，用于对齐合并查询的列数）。
- `src/server/logger-analytics-percentiles.ts`（+52，243 → 295 行）：新增 `readRangeSummary(db, from, to, filter)`——`WITH analytics_rows AS MATERIALIZED` 物化一次，`summary` CTE 聚合 `METRIC_SQL`，`ranked` / `percentiles` CTE 直接在 `analytics_rows` 的 `duration_ms` / `first_token_ms` / `post_first_token_ms` / `generation_tps` 列上排名（这些列已按相同有效性规则置空或计算），用 `UNION ALL` 一次返回摘要指标行与四项分位数；`setReadBigInts(true)` 保留摘要指标的安全整数保护，分位数值在读取时转回 number。
- `src/server/logger-analytics.ts`（+11 / −10，788 → 789 行）：`readSummary` 在未传入预计算指标（上一周期路径）时调用 `readRangeSummary` 一次取回指标与百分位；`readPreviousPeriod` 不再单独调用 `readSummaryMetric`。主范围摘要（指标来自快照）与近 5 分钟摘要（指标来自概览查询）仍只跑百分位查询。
- 行为不变：上一周期的指标与 P50/P95/samples 与旧实现一致；该路径 `request_logs` 扫描由 2 次降为 1 次。

## 2027-01-01 · 概览窗口合并为单次物化查询（Round 161）

完整统计快照带 `includeOverview`（分析仪表盘每次刷新都带）时，`readOverview` 此前分别执行 4 条指标查询：近 1 分钟、近 5 分钟（`readSummary` 内含一次指标扫描）、今日、保留全量（`0000-01-01` 至 `9999-12-31`）。其中保留全量会物化整表 `analytics_rows`，另外 3 条再各自扫描一次。

- `src/server/logger-analytics-sql.ts`（+12，363 → 375 行）：新增 `overviewMetricsSql(filterSql)`——`WITH analytics_rows AS MATERIALIZED` 物化一次范围内全部行，四个分支按 `time` 切片聚合 `METRIC_SQL`（`one_minute` / `five_minutes` / `today` 带时间条件，`retained` 无时间条件）。
- `src/server/logger-analytics.ts`（+27 / −16，777 → 788 行）：`readOverview` 改为执行一次 `overviewMetricsSql`，按 `dimension` 读取四组指标；近 5 分钟 `readSummary` 复用该指标（不再触发 `readSummaryMetric`），百分位查询保持不变；新增 `RETAINED_RANGE_FROM` / `RETAINED_RANGE_TO` 常量。
- 行为不变：四个窗口的指标、今日起止时间与 `average_rpm` / `average_tpm` 与旧实现一致；概览指标扫描由 4 次降为 1 次。

## 2027-01-01 · 无模型筛选时模型选项并入统计快照（Round 160）

统计快照（`readStatsSnapshot`）除主快照查询外，还单独执行一条 `modelOptionsSql` 查询扫描 `request_logs` 来生成模型选择器的 `model_options`（范围忽略模型筛选）。当请求本身没有模型筛选（`options.model === undefined`）时，该范围与主快照 `analytics_rows` 完全相同，却多扫描一遍。

- `src/server/logger-analytics-sql.ts`（+17 / −2，348 → 363 行）：`statsSnapshotSql(filterSql, calendarOffsetSql, view?, includeModelOptions = false)` 新增可选分支 `'model_option'`：从已物化的 `analytics_rows` 按 `response_model` 分组，输出与 `METRIC_SQL` 对齐的 14 列（`COUNT(*) AS requests` 其余填 0 / NULL）。
- `src/server/logger-analytics.ts`（+38 / −14，753 → 777 行）：`options.model === undefined` 时不再执行 `modelOptionsSql`，直接从快照行读取 `model_option`；存在模型筛选时保留原独立查询（范围需忽略模型筛选）。新增 `compareModelOptions` 复现原 SQL 排序（`requests DESC`、命名模型先于 `null`、名称 BINARY 升序），两条路径统一在 JS 中排序。
- 行为不变：`model_options` 内容、范围与排序不变；无模型筛选的统计请求少一次 `request_logs` 扫描。

## 2027-01-01 · 无模型筛选时共享筛选分面扫描（Round 159）

筛选日志页（搜索、耗时阈值、端点、凭据等高级筛选）此前固定物化两个 CTE：`matching`（含全部筛选）与 `model_matching`（仅去掉模型筛选，供模型分面使用），两段都扫描 `request_logs`。当没有模型筛选（`responseModel` 与 `drilldown.model` 均未设置）时两者条件完全相同，却仍扫描两遍。

- `src/server/logger-page.ts`（+24 / −11，267 → 280 行）：`readFilteredFacets` 判定 `sharedModelScope`；为真时 `matching` CTE 直接多投影 `(${LOG_EFFECTIVE_MODEL_SQL}) AS effective_model`，模型分面分支改从 `matching` 读取，不再创建 `model_matching`、参数也不再重复绑定 `modelBase.params`。存在模型筛选（`responseModel` 或 `drilldown.model`）时保持双 CTE 行为不变（模型分面必须忽略模型筛选）。
- `test/log-page-reader.test.ts`（+16）：新增用例断言无模型筛选的筛选页 SQL 不含 `model_matching` 且模型分面读 `matching`，有模型筛选时仍使用 `model_matching`。
- 行为不变：计数、模型分面与接口响应一致；筛选页扫描次数由 2 次减为 1 次。

## 2027-01-01 · 合并日志页无筛选分面查询（Round 158）

无高级筛选的日志页快照（`logger-page.ts` 的 `readPageSnapshot`）此前依次执行 8 条语句：日志行、`total`、`all_total`、路由计数、状态计数、Host 计数、模型计数、`MAX(id)`。本轮把 `total` / `all_total` / 路由 / 状态 / Host（读 `request_log_facets`）与模型分面（读 `request_logs`，受益于 Round 156 的表达式索引）合并为一条 `UNION ALL` 语句；筛选路径的分面查询也顺带合并了 `all_total`。

- `src/server/logger-page.ts`（+79 / −118，320 → 267 行）：新增 `readUnfilteredFacets(db, options)` 单语句返回 `total`、`all_total`、`counts`、`status_counts`、`host_counts`、`model_counts`；`readFilteredFacets` 增加 `all_total` 分支；`readPageSnapshot` 改用统一分面结果（无筛选页从 8 条语句降为 3 条：日志行、分面联合查询、`MAX(id)`）；删除不再使用的 `routeCounts` / `readStatusCounts` / `hostCounts` / `modelCounts`。Host 与模型排序在 JS 中复现原 SQL 的 `total DESC` + 名称 BINARY 升序（未知模型殿后）。
- `test/log-page-reader.test.ts`（+20）：新增用例断言无筛选页的完整分面结果并验证 `DatabaseSync.prototype.prepare` 只被调用 3 次。
- 行为不变：计数、排序、`all_total` 与接口响应一致。

## 2027-01-01 · 稳定真实 IO 与时序敏感测试的超时预算（Round 157）

全量并行测试时，若干真实 SQLite / 子进程用例偶发超过 Vitest 默认 5s 测试超时或 1s `vi.waitFor` 超时（Round 146、152–156 的隔离检查中多次复现；单独运行均在约 1–2s 内通过，与改动无关）。本轮只放宽这些测试的超时预算，断言与测试逻辑不变。

- `test/logger-incremental-reclaim.test.ts`：5 处 600 行真实 SQLite 增量回收测试声明（`it.each([512, 4000])` 两例与 4 个 `it`）追加 15s 超时。
- `test/logger-body-retention.test.ts`：2 个 `it.each` 回收用例的 `vi.waitFor` 由默认 1s 放宽到 5s，测试超时 15s。
- `test/server-startup-cleanup.test.ts`：等待子进程写入探针 PID 与 `CompactGate listening` 的 `vi.waitFor` 由 3s / 默认 1s 放宽到 10s，测试超时 20s。
- 无运行时行为变化，无断言修改。

## 2027-01-01 · 有效响应模型表达式索引（Round 156）

日志页的模型分面聚合（`modelCounts`）此前对 `request_logs` 全表扫描并按 `CASE WHEN response_model_source = 'target_fallback' THEN target_model ELSE response_model END` 分组，精确模型筛选也只能整表扫描。本轮为有效模型表达式建立索引。

- `src/server/logger-migrations.ts`：`ensureLogQueryIndexes` 新增 `idx_request_logs_effective_model ON request_logs((${LOG_EFFECTIVE_MODEL_SQL}))`（非部分、非唯一，与既有 profile/scene 索引同在每次打开时 `CREATE INDEX IF NOT EXISTS`，旧库自动补齐）。
- `test/logger.test.ts`：索引断言补上 `idx_request_logs_effective_model`；新增测试验证旧库重新打开会补建该索引、模型分面聚合走索引且不再需要 `TEMP B-TREE FOR GROUP BY`、精确模型筛选走索引查找。
- 合成 5 万行基准（本机）：模型分面聚合约 29.7ms → 2.6ms（约 11 倍），模型筛选 0.41ms → 0.26ms，路由 + 模型筛选 1.57ms → 0.45ms。
- 行为不变：仅新增索引，查询结果与接口响应不变。

## 2027-01-01 · 配置表单 API Key 映射辅助函数（Round 155）

- `src/ui/config/config-form-state.ts`（+39 / −50）：新增 `apiKeyPoolEntry(key: PublicApiKeyEntry): FormKeyPoolEntry` 与 `apiKeyComparisonKey(entry: FormKeyPoolEntry)`；`formFromConfig` 的 `codexPrimaryApiKeys` / `claudePrimaryApiKeys` 改为 `.map(apiKeyPoolEntry)`，`draftComparisonState` 的两处比较元组改为 `.map(apiKeyComparisonKey)`；补充 `PublicApiKeyEntry` 类型导入。
- 行为不变：映射字段、可选策略展开条件、默认值（`priority ?? 0`、`priority === "" ? 0 : priority`）与数组顺序完全一致。

## 2027-01-01 · 路由预览公共字段共享对象（Round 154）

- `src/server/routing.ts`（+16 / −22）：`previewRoute` 抽出 `previewBase`（`route`、`compaction_mode`、`detection_source`、`method`、`path`、`upstream_url`、`upstream_host`、`ingress_protocol`、`upstream_protocol`、`translation_mode` 十个公共字段），primary 与 compact 分支只补充 `source_model` / `target_model` / `body_rewritten` / `stream_removed`；为独立后的 `ingressProtocol` 标注 `UpstreamProtocol`、`translationMode` 标注 `RoutePreviewResponse["translation_mode"]`。
- 行为不变：两分支返回对象的字段集合、值与键序与旧实现一致。

## 2027-01-01 · 慢查询与保留区间 SQL 迁入 SQL 词汇模块（Round 153）

- `src/server/logger-analytics-sql.ts`（300 → 348 行）：新增 `RETAINED_RANGE_SQL`、`SLOWEST_QUERIES`（四类排名的列 / 有效条件 / 方向）、`SlowestKind` 与 `slowestListsSql(filterSql)`（物化 `analytics_rows` 一次，四个 `ROW_NUMBER()` 排名分支按 position 截取前 5 条后 `UNION ALL`）。
- `src/server/logger-analytics.ts`（790 → 753 行）：删除 `SLOWEST_REQUEST_LIMIT`、`SLOWEST_QUERIES`、`SlowestKind` 与分支构造，改为调用 `RETAINED_RANGE_SQL` / `slowestListsSql`；移除不再使用的 `analyticsRowsSql` 导入。统计 SQL 文本全部集中到 SQL 模块。
- 行为不变：脚本核对保留区间查询、分支构造与最终 SQL 模板与 HEAD 逐字一致；参数绑定顺序不变。

## 2027-01-01 · 复用共享分析指标类型（Round 152）

- `src/ui/analytics/analytics-data.ts`（+2 / −24）：`AnalyticsTrendPoint` 由手抄 22 个字段改为 `LogStatsMetric & Required<LogTrendPercentiles> & { key: string; label: string }`，字段集合与必填性一致。
- `src/shared/types-logs.ts`（+2 / −12）：`LogProfileBucket` 改为 `extends Omit<LogStatsMetric, "normal_requests" | "average_first_token_ms" | "average_post_first_token_ms">`，保留 `profile_id` / `profile_name` 与原注释。
- 行为不变：纯类型层调整（净 −32 行）。

## 2027-01-01 · 共享日志筛选字段类型（Round 151）

同一组日志筛选字段（`route` / `status` / `host` / `search` + 19 个可选条件）在四处各声明了一遍：`LogFilterState`（URL 状态）、`LogPageQuery`（查询参数）、`fetchLogPage` 的匿名参数类型与 `LogExportFilters`（导出筛选，`host` 可为 `null`）。

- `src/ui/logs/log-utils.ts`（+46 / −24）：新增导出接口 `LogFilterCriteria`（23 个公共筛选字段及 JSDoc 注释）；`fetchLogPage` 参数类型改为 `LogFilterCriteria & { limit: number; offset: number; beforeSequence?: number }`。
- `src/ui/logs/log-filter-url.ts`（+3 / −45）：`export type LogFilterState = LogFilterCriteria;`；清理仅接口使用的 shared 类型导入。
- `src/ui/logs/log-feed-query.ts`（+2 / −44）：`LogPageQuery extends LogFilterCriteria { limit: number; }`；删除仅接口使用的 shared 类型导入。
- `src/ui/logs/log-export.ts`（+3 / −24）：`LogExportFilters extends Omit<LogFilterCriteria, "host"> { host: string | null; }`；shared 类型导入收缩为 `RequestLogEntry` / `RequestLogPage`。
- 行为不变：纯类型层调整，四处展开后的字段集合、可选性与类型一致（净 −83 行）。

## 2027-01-01 · 共享按请求 ID 单行查询语义（Round 150）

`RequestLogger.getByRequestId`、`getStoredBodies`、`getCaptureByRequestId` 与 `CaptureStateLogStore.markCapturePurgedByRequestId` 都按 `request_id` 查询 `LIMIT 2` 并各自重复「0 行 / 多行 / 单行」判定；其中 `getByRequestId` 与 `markCapturePurgedByRequestId` 还重复了 `SELECT ${RECENT_LOG_FIELDS}` 查询与 `rowToLogEntry` 映射。

- `src/server/logger-helpers.ts`（+12）：新增 `SingleRowLookup<T>` 类型与 `lookupSingleRow(rows)`，把单行判定收敛为 `{ status: "found"; row }` 联合。
- `src/server/logger-schema.ts`（+20 / −1）：新增 `readLogEntriesByRequestId(db, requestId)`，按 `request_id` 执行 `LIMIT 2` 查询并映射为日志条目。
- `src/server/logger.ts`（+16 / −37）：三个按 ID 读取方法改用 `lookupSingleRow`，`getByRequestId` 改用 `readLogEntriesByRequestId`；不再直接引用 `RECENT_LOG_FIELDS` 与 `rowToLogEntry`。
- `src/server/logger-capture-state.ts`（+5 / −16）：`markCapturePurgedByRequestId` 改用 `lookupSingleRow(readLogEntriesByRequestId(...))`。
- 行为不变：`not_found` / `multiple` / `found` 判定与 `LIMIT 2` 上限不变。

## 2027-01-01 · 日志详情筛选回调共享对象（Round 149）

`LogsPage.tsx` 把同一组 10 个筛选回调（`onFilterHost`、`onFilterKeyName`、`onFilterProfileId`、`onFilterOutcome`、`onFilterResultCategory`、`onFilterEndpoint`、`onFilterStatus`、`onFilterErrorSummary`、`onFilterSearchRecovery`、`onFilterScene`）逐项手写给移动卡片、桌面详情面板与固定链接详情面板三处，新增筛选回调要改三处。

- `src/ui/logs/LogsPage.tsx`（+17 / −30）：在组件内抽出 `detailFilterProps` 单一对象，`<LogMobileCard>`、桌面 `<LogDetailPanel>` 与固定链接 `<LogDetailPanel>` 改为 `{...detailFilterProps}`；移动卡片与桌面面板保留 `onFilterModel`，各自保留 `onPreviewRoute` / `onCollapse`，固定链接面板仍不传 `onFilterModel`。
- 行为不变：三处组件收到的 prop 集合与取值与旧实现一致。

## 2027-01-01 · 清理未使用导出并稳定重启健康检查测试（Round 148）

- 删除两处零引用导出：`src/ui/logs/log-views.ts` 的 `logViewHasFilters`（已由 `logViewQuery` / `logViewMatchesFilters` 覆盖）与 `src/shared/model-access.ts` 的 `MODEL_ACCESS_MODES`（合法值判断由 `isModelAccessMode` 承担）。
- `test/restart-service-target.test.ts` 的 `COMPACTGATE_HEALTHCHECK_RETRIES` 由 `"1"` 改为 `"2"`：`scripts/service-common.sh` 的 `wait_for_server` 用整数 `SECONDS` 计算截止时间，1 秒窗口在跨整秒边界时即使 mock 全部成功也会判定失败（Round 146 隔离检查中实际触发过一次）；2 秒窗口消除该抖动，断言不变。
- 无运行时行为变化。

## 2027-01-01 · 统计 SQL 语句迁入 SQL 词汇模块（Round 147）

Round 145 把 token 派生表达式、`analyticsRowsSql`、`METRIC_SQL`、桶定义与桶键拆到了 `src/server/logger-analytics-sql.ts`，但 `logger-analytics.ts` 仍内联四条统计语句的 SQL 文本与三段枚举列表 SQL。本轮把它们也迁入 SQL 模块，使 SQL 文本只有一个归属，`logger-analytics.ts` 只保留参数绑定、行映射与结果组装。

- `src/server/logger-analytics-sql.ts`（146 → 300 行）：新增内部常量 `STREAM_OUTCOME_SQL`、`RESULT_CATEGORY_SQL`、`CLAUDE_SCENE_SQL`（由 `shared` 的枚举生成）与 `LOG_ERROR_SUMMARY_SQL` 依赖；新增四个导出函数 `statsSnapshotSql(filterSql, calendarOffsetSql, view)`（完整快照 UNION ALL，含可选 `day` 与 `usage` 视图分支）、`modelOptionsSql(filterSql)`（模型选择器聚合）、`summaryMetricSql(filterSql)`（单范围 `METRIC_SQL` 聚合）、`searchRecoverySql(filterSql)`（`web_search_recovery` 有效记录聚合）。
- `src/server/logger-analytics.ts`（922 → 790 行）：删除四条内联 SQL 与三段枚举列表常量，改为调用 SQL 模块函数；清理不再使用的 import（`STREAM_OUTCOMES`、`REQUEST_RESULT_CATEGORIES`、`CLAUDE_SCENES`、`WEB_SEARCH_RECOVERY_REASONS` / `OUTCOMES`、`LOG_ERROR_SUMMARY_SQL`、`METRIC_SQL` 与四个桶键 SQL）。
- 行为不变：四条 SQL 字符串与旧模板逐字一致（脚本核对快照 / 模型选项 / 单范围汇总 / 搜索回退四段文本），参数绑定顺序不变。

## 2027-01-01 · 共享统计行读取器与日志页筛选基底（Round 146）

`logger-analytics.ts` 中 `by_model` / `by_profile` 的用量字段、`by_model` / `by_endpoint` / 趋势桶的分位数字段、以及两张直方图的桶计数各自重复展开同一组字段映射；`logger-page.ts` 的 `readFilteredFacets` 也把 20 个筛选字段写了两遍（`matching` 与 `modelBase`）。本轮把它们收敛为单一映射。

- `src/server/logger-analytics.ts`：新增 `readUsageRow(row)`（`by_model` 与 `by_profile` 共用的 10 个用量聚合字段）、`readPercentilePairFields(percentiles)`（延迟四项 P50/P95）、`readPercentileFields(percentiles)`（在前者上追加生成速率两项，供趋势桶与 `by_model` 使用）、`readBucketCounts(rows, bucketCount)`（两张直方图共用的桶计数）。`by_model` 仍在共用字段之后按原顺序追加 `average_first_token_ms` / `average_post_first_token_ms` / `average_generation_tps`，`by_profile` 追加 `average_generation_tps`，`by_endpoint` 使用无生成速率的配对字段，输出键与顺序不变。
- `src/server/logger-page.ts`：`readFilteredFacets` 抽出 `baseFilters`（search、keyName、时长 / 首 token / post-first-token / 生成速率阈值、outcome、resultCategory、endpoint、statusCode、errorSummary、searchRecovery、claudeScene、profileId），`matching` 追加 `drilldown` + `responseModel`，`modelBase` 追加去掉 `model` 的 `drilldown`。`buildWhereClause` 内部按固定顺序生成条件与参数，输出 SQL 与绑定顺序不变。
- 改动：`logger-analytics.ts` +76 / −75（922 行），`logger-page.ts` +8 / −22（净 −13 行）。

## 2027-01-01 · 日志统计 SQL 词汇独立模块（Round 145）

`src/server/logger-analytics.ts` 中部内联了整套统计 SQL 词汇：token 有效值与派生表达式（`validToken`、`CACHE_READ_TOTAL`、`TOTAL_INPUT`、`EFFECTIVE_TOTAL` 等）、行投影 `analyticsRowsSql`、`METRIC_SQL`，以及四张直方图的桶定义与 `CASE` 桶键（其中三段只是把同一模板换成不同列名）。本轮把这部分拆到 `src/server/logger-analytics-sql.ts`，并用 `bucketKeySql(column, upperBounds)` 统一四段桶键生成。

- 新增 `src/server/logger-analytics-sql.ts`（146 行）：导出 `analyticsRowsSql`、`METRIC_SQL`、`DURATION_BUCKETS`、`DURATION_BUCKET_KEY_SQL`、`FIRST_TOKEN_BUCKET_KEY_SQL`、`POST_FIRST_TOKEN_BUCKET_KEY_SQL`、`GENERATION_TPS_BUCKETS`、`GENERATION_TPS_BUCKET_KEY_SQL`；`bucketKeySql` 由各桶的 `max_ms` / `max_tps` 上界生成与原文本逐字相同的 `CASE`（末桶 `ELSE` 开区间）。只依赖 `logger-helpers.ts` 的 `LOG_*_SQL` 常量与 `shared/types` 的桶类型。
- `src/server/logger-analytics.ts`（1,051 → 921 行）：删除 SQL 词汇区段与四段重复桶键模板，改为从 `./logger-analytics-sql.js` 导入；`logger-helpers` 的 import 只保留仍在使用的 `LOG_STANDALONE_ERROR_SQL` / `LOG_EFFECTIVE_MODEL_SQL` / `LOG_ERROR_SUMMARY_SQL` / `normalizeRoute` / `readNumber`。
- 行为不变：所有 SQL 字符串逐字一致（桶键模板与列名映射不变），参数绑定顺序不变。

## 2027-01-01 · 分析图表组件拆分为独立模块（Round 144）

`src/ui/analytics/AnalyticsShared.tsx`（1,179 行）同时承载面板壳层 / 分段控件 / 排序表头 / 延迟表格单元格、分布与排行组件，以及 7 个图表组件（趋势图、时段分布、两张直方图、Token 构成图与图表读数条）。本轮把图表组件拆到 `src/ui/analytics/AnalyticsCharts.tsx`，`AnalyticsShared.tsx` 1,179 → 518 行。

- 新增 `src/ui/analytics/AnalyticsCharts.tsx`（674 行）：`TrendMetric` / `TrendDurationStat` / `trendMetricValue` / `trendMetricLabel` / `DurationSeries` / `durationStatValue` / `generationStatValue` / `AnalyticsTrendChart` / `AnalyticsHourProfile` / `AnalyticsDurationHistogram` / `AnalyticsSpeedHistogram` 与 `TOKEN_SERIES` / `AnalyticsTokenBreakdownChart` / `MARKER_GAP_PX` / `sampleMarkerIndexes` / `useChartCursor` / `ChartReadout`，函数体逐字搬移。
- `src/ui/analytics/AnalyticsShared.tsx`（518 行）：删除图表区间并清理不再使用的 import；面板、分段控件、排序表头、`AnalyticsLatencyHeaders` / `AnalyticsLatencyCells`、`AnalyticsModelSpeed` / `AnalyticsSearchRecovery` / `AnalyticsSlowestRequests` / `AnalyticsDistribution` 与筛选词汇保留。
- 调用方：`AnalyticsDashboardPage.tsx`（4 个图表）、`UsageAnalyticsPage.tsx`（`AnalyticsTokenBreakdownChart`）、`AnalyticsSceneTrend.tsx`（`ChartReadout`）与 `test/ui-analytics.test.ts`（5 个图表）改从 `./AnalyticsCharts.js` 导入。
- 行为不变：组件实现、类名、aria、读数与指针交互逐字一致。

## 2027-01-01 · 日志页动效原语拆分为独立模块（Round 143）

`src/ui/logs/LogsPage.tsx`（约 1,430 行）顶部内联了整组行 / 卡片动效原语：行键与可聚焦行查询（`logEntryKey` / `logRowTriggers`）、framer-motion 别名（`MotionDiv` / `MotionSpan` / `MotionTr`）、详情与减弱动效过渡（`detailTransition` / `REDUCED_MOTION_TRANSITION`）、视口懒挂载行 / 卡片（`LogMotionRow` / `LogMotionCard`）与按组动画壳（`LogAnimationGroup` / `LogGroup`）。本轮把它们拆到 `src/ui/logs/log-motion.tsx`。

- 新增 `src/ui/logs/log-motion.tsx`（64 行）：导出上述 11 个名称，函数体与常量逐字搬移。
- `src/ui/logs/LogsPage.tsx`（1,429 → 1,383 行）：改为从 `./log-motion.js` 导入，清理不再使用的 `memo` / `ReactNode` / `motion` / `HTMLMotionProps` / `LogRowCells` / `sameLogEntries` import；`STATUS_CODE_FILTER_OPTIONS` 与页面其余 `AnimatePresence` 保留。
- 行为不变：DOM、类名、framer-motion 属性、memo 比较器与键盘行选择器逐项一致。

## 2027-01-01 · 分析 CSV 导出拆分为独立模块（Round 142）

`src/ui/analytics/analytics-data.ts`（1,024 行）同时承载统计读取 hook、时间范围与趋势分组、排序与格式化工具，以及约 310 行 CSV 构建 / 下载函数（25 个导出）。本轮把 CSV 导出拆到 `src/ui/analytics/analytics-csv.ts`，`analytics-data.ts` 只保留数据读取与展示辅助（1,024 → 704 行）。

- 新增 `src/ui/analytics/analytics-csv.ts`（321 行）：`usageCsv` / `trendCsv` / `usageModelCsv` / `usageProfileCsv` / `modelLatencyCsv` / `endpointLatencyCsv` / `modelPathCsv` / `sceneTrendCsv` / `hourProfileCsv` / `distributionRow` / `distributionCsv` / `profileDistributionCsv` / `searchRecoveryCsv` / `DistributionCsvRow` 与对应 `download*Csv` 触发器；仅依赖 `shared/csv`、`shared/claude-scheduling`、`shared/types` 与 `analytics-data` 的 `cacheHitRate` / `inputDate` / `AnalyticsTrendPoint` / `HourlyProfileBucket` / `SceneTrendBucket`（单向依赖，无环）。
- `src/ui/analytics/analytics-data.ts`：移除 CSV 区段与不再使用的 `csvDocument` / `downloadCsv` import 及 `LogProfileBucket` / `LogSearchRecoveryStats` 类型 import。
- `AnalyticsDashboardPage.tsx`、`UsageAnalyticsPage.tsx`：CSV 导入改从 `./analytics-csv.js`。
- 测试：`test/ui-analytics.test.ts`、`test/logger-analytics.test.ts` 的 CSV 函数导入改从 `analytics-csv.js`；`test/ui-analytics-breakdowns.test.tsx`、`test/ui-analytics-trend-drilldown.test.tsx`、`test/ui-analytics-profile-filter.test.tsx` 的 `vi.spyOn(analyticsData, "download…")` 改指向 `analyticsCsv` 模块命名空间（断言不变）。
- 行为不变：函数体逐字搬移。

## 2027-01-01 · 共享类型按领域拆分（Round 141）

`src/shared/types.ts`（1,734 行、170 个类型声明）是 server、UI 与测试共用的唯一类型入口，全部声明堆在一个文件里。本轮按依赖 DAG 拆成四个领域模块，`types.ts` 保留为 barrel，既有 `shared/types.js` 导入点（127 处）不变。

- `src/shared/types-core.ts`（97 行）：共享基础词汇与枚举（`RouteKind`、`StreamOutcome`、`RequestResultCategory`、`OAuthAccountStatus`、`ClaudeScene` 等）与 Codex 客户端 / 版本状态；`ClaudeKeySelectionReason` 从健康块移入此处，使路由预览类型只依赖 core。
- `src/shared/types-config.ts`（540 行）：模型访问与密钥策略、`UpstreamConfig` / `CompactGateConfig`、Web 搜索配置与恢复、保存档案、公开配置、配置备份 / 导入差异、`PrimarySelectionReason` 与路由预览响应；只导入 core。
- `src/shared/types-logs.ts`（691 行）：`RequestLogEntry`、抓包记录、分页、统计摘要与 `LogStatsSnapshot` 等；导入 core 与 config（Web 搜索恢复类型）。
- `src/shared/types-health.ts`（437 行）：客户端身份、Primary / Claude 调度健康、健康响应、Studio SSE 事件与实时请求、能力探测；导入 core、config 与 logs。
- `src/shared/types.ts`（9 行）：barrel，`export * from` 四个模块。拆分是逐行纯移动（config / logs / health 内容与原文件逐字一致，core 仅追加移入的 `ClaudeKeySelectionReason`）；依赖图为无环 DAG（core ← config ← logs ← health，架构边界测试通过）。

## 2027-01-01 · 分位查询引擎拆分为独立模块（Round 140）

`src/server/logger-analytics.ts` 同时承载范围过滤、主聚合快照、摘要/概览、搜索回退、分位查询引擎与最慢列表；其中分位引擎（闭集列、有效性条件、排名公式与三个单次扫描查询）自包含且是 Round 129/139 反复演进的部分。本轮把它拆到 `src/server/logger-analytics-percentiles.ts`，并让调用方传入已计算的 `statsScopeFilter` 结果。

- 新增 `src/server/logger-analytics-percentiles.ts`：导出 `StatsScopeFilter` / `TrendCalendar` / `PercentileSummary` / `PercentileSet` / `TrendPercentileBucket` 与 `readRangePercentiles(db, from, to, filter)`、`readDimensionPercentiles(db, from, to, filter)`、`readTrendPercentiles(db, from, to, filter, calendar)`；私有常量 `PERCENTILE_COLUMNS` / `PERCENTILE_BASE_SQL` / `PERCENTILE_VALID_SQL` / `PERCENTILE_RANK_SQL` / `DIMENSION_PERCENTILE_KEYS` 随迁，SQL 与参数绑定顺序不变。
- `src/server/logger-helpers.ts`：`readNumber`（bigint 安全整数校验 + `readNullableNumber ?? 0`）从 `logger-analytics.ts` 移入并导出。
- `src/server/logger-analytics.ts`：删除分位类型、常量、三个读取函数与本地 `readNumber`；`readStatsSnapshot` 复用顶部 `filter` 与 `calendar` 调用趋势与分区百分位，`readSummary` 传入 `statsScopeFilter(options)`。文件 1,269 → 1,051 行。
- 行为不变：SQL 文本、绑定顺序、返回结构与排名公式逐项一致。

## 2027-01-01 · 日志统计慢查询与分区百分位单次扫描（Round 139）

接 Round 129 的查询合并，`readStatsSnapshot` 还有两处对同一范围重复物化：四条“最慢请求”查询各自 `WITH analytics_rows AS MATERIALIZED (...)` 完整投影一次（加上主聚合查询共 5 次物化），模型与端点分区百分位各扫描一次并各自投影 `base`（2 次）。本轮各合并为一条查询。

- `src/server/logger-analytics.ts`：
  - `readSlowestLists(db, options)`：一条 `WITH analytics_rows AS MATERIALIZED …` 查询里用四个 CTE 分支（`duration` / `first_token` / `post_first_token` / `generation`）各自以 `ROW_NUMBER() OVER (ORDER BY <列> <方向>, time DESC, request_id)` 取前 `SLOWEST_REQUEST_LIMIT`（5）行，外层 `UNION ALL` 返回带 `kind` 与 `position` 的行，JS 侧按 `position` 归入四个列表；替代按 kind 调用四次的 `readSlowestRequests`。
  - `readDimensionPercentiles(db, options)`：一条查询里 `base` 一次投影 `model_key`（`LOG_EFFECTIVE_MODEL_SQL`）、`endpoint_key`（`LOG_DISPLAY_ENDPOINT_SQL`）与四列分位源，`ranked` 由 2 个维度 × 4 个指标的 8 个分支组成，返回 `{ byModel, byEndpoint }` 两个 `Map`；替代 `readPartitionedPercentiles` 的两次调用。
  - 完整统计快照查询数：约 20 → 16（最慢 4 → 1，分区百分位 2 → 1）；`analytics_rows` 物化次数 5 → 2（主聚合 + 最慢列表）。
- 行为不变：分位口径、样本量、最慢列表排序（并列 `time DESC, request_id`）与返回字段逐项一致；Round 129 的 `test/logger-analytics-percentiles.test.ts` 与既有统计测试不改断言通过。

## 2027-01-01 · 查看器焦点恢复 hook 共享（Round 138）

日志抓包查看器 `LogCaptureViewer.tsx` 与 SQLite 正文查看器 `LogStoredBodyViewer.tsx` 各写一份完全相同的 8 行 `useLayoutEffect`：状态切换导致触发按钮卸载、焦点落回 `document.body` 时，把焦点移回激活的 `[role="tab"][aria-selected="true"]` 或查看器容器内按钮。本轮抽出共享 hook。

- 新增 `src/ui/logs/useViewerFocusRestore.ts`：`useViewerFocusRestore(restoreFocus, viewState, container)`，依赖 `[viewState]`，逻辑与原实现逐项一致。
- `src/ui/logs/LogStoredBodyViewer.tsx`：删除本地 `useLayoutEffect` 与不再使用的 import，改用 hook。
- `src/ui/logs/LogCaptureViewer.tsx`：删除本地副本改用 hook（另一处 `entry.capture_status` 重置的 `useLayoutEffect` 保留）。
- 行为不变；两查看器 +5 / −18，新增 hook 文件 20 行。

## 2027-01-01 · 日志页筛选状态构造共享（Round 137）

`src/ui/logs/LogsPage.tsx` 里 `exportFilters()`（导出载荷 `LogExportFilters`）与 `currentFilters()`（可分享 URL `LogFilterState`）各写一份 22 个字段的筛选状态构造，逐项相同，只有 `host` 不同（导出把“全部 Host”哨兵值映射为 `null`）。本轮把共享部分收进组件内 `selectedFilters(host)`。

- `src/ui/logs/LogsPage.tsx`：新增组件内 `selectedFilters(host: string): LogFilterState`；`currentFilters()` 改为 `selectedFilters(hostFilter)`；`exportFilters()` 改为 `{ ...selectedFilters(hostFilter), host: hostFilter === ALL_HOSTS_FILTER ? null : hostFilter }`。
- `exportAllQuery()`（游标分页查询，显式传 `undefined` 字段与 `limit` / `offset`）语义不同，保持原样。
- 行为不变；净减 19 行（+8 / −27）。

## 2027-01-01 · 公开凭据摘要共享（Round 136）

`PublicCredentialState` 是 `/api/health` 与公开配置视图共用的凭据展示合同，但把 `(upstream, resolvedCredential, oauth)` 映射到该合同的 9 字段逻辑在 `config-public.ts` 的 `publicUpstream` 与 `health.ts` 的 `routeState` 各写一份（含 OAuth 状态到 `api_key_configured` 的判定、`oauth_status` 缺省 `missing`、key 尾四位）。本轮把它收到 `credentials.ts` 的 `publicCredentialState`。

- `src/server/credentials.ts`：新增 `OAuthStatusLookup` 接口（`OAuthStore` 结构满足）与 `publicCredentialState(upstream, credential, oauth?)`，返回 `PublicCredentialState` 的 9 个字段（`api_key_env`、`stored_api_key`、`stored_api_key_tail`、`api_key_configured`、`api_key_source`、`active_api_key_env`、`active_credential_scope`、条件 `oauth_account_id` / `oauth_status`）。
- `src/server/config-public.ts`：`publicUpstream` 改为 `...publicCredentialState(upstream, credential, oauth)`；`directApiKeyConfigured` 仍用于 `stored_api_key_count`。
- `src/server/health.ts`：`routeState` 改为 `...publicCredentialState(upstream, credential, oauth)`。
- 行为不变：字段名、取值与条件出现规则逐项一致（`config-public.ts` 返回对象键顺序略有调整，JSON 语义不变）。

## 2027-01-01 · 代理事务结果映射共享（Round 135）

OpenAI primary 与 compact 两条代理路径在收尾时都把已完成的 `OpenAiProxyTransactionState` 映射成 `PrimaryRouteResult` 交给 `primaryFailover.recordResult`，两处各写一份 9–10 个字段的对象字面量（primary 含 `responseId: transaction.responseId`，compact 不含，响应 ID 由粘性层回退解析响应体）。本轮把共享字段收进 `openai-proxy-shared.ts` 的 `primaryResultFromTransaction(transaction)`。

- `src/server/openai-proxy-shared.ts`：新增 `primaryResultFromTransaction(transaction)`，返回 `{ status, accountFailure, errorSummary, streamOutcome, responseBody, responseHeaders, firstTokenMs, usage }`（导入 `PrimaryRouteResult` 类型）。
- `src/server/openai-proxy-compact.ts`：`finally` 中的 `recordResult` 改用 `primaryResultFromTransaction(transaction)`，字段集合与原先一致（不含 `responseId`）。
- `src/server/openai-proxy-primary.ts`：改用 `{ responseId: transaction.responseId, ...primaryResultFromTransaction(transaction) }`，保留原先显式传入的 `responseId`，并注释说明 compact 不传的原因。
- 行为不变；Claude 路径的 `claudeKeyPool.recordResult` 字面量字段集合不同，保持原样。

## 2027-01-01 · 分析偏好模型与耗时表格列共享（Round 134）

分析仪表盘与用量页的偏好类型（`AnalyticsPreferences` / `UsagePreferences` 与排序键类型）此前定义在两个页面组件里，URL 编解码模块 `analytics-url.ts` 因此反向依赖页面组件；默认偏好也在 `AnalyticsDashboardPage.tsx` 与 `analytics-url.ts` 各写一份完全相同的字面量，用量页与 URL 模块各有一份 `DEFAULT_USAGE_*_SORT`。同时仪表盘“模型耗时”与“端点耗时”两张表把 11 个排序表头与 11 个指标单元格各复制一份。本轮把偏好模型与默认值收到独立模块，并把两张耗时表的列收成共享组件。

- 新增 `src/ui/analytics/analytics-preferences.ts`：`AnalyticsSourceDimension` / `AnalyticsDistributionMeasure` / `LatencyTrendStat` / `ModelSortKey` / `EndpointSortKey` / `ModelPathSortKey` / `UsageModelSortKey` / `UsageProfileSortKey`、`AnalyticsPreferences`、`UsagePreferences`，以及唯一一份 `DEFAULT_ANALYTICS_PREFERENCES`、`DEFAULT_USAGE_MODEL_SORT`、`DEFAULT_USAGE_PROFILE_SORT` 与 `defaultUsagePreferences(now?)`（`defaultUsageDates` + 默认粒度 / 度量 / 排序 / 通道）。
- `src/ui/analytics/analytics-url.ts`：改为从 `analytics-preferences.ts` 导入类型与默认值（不再导入页面组件）；用量读写用 `defaultUsagePreferences()` 的字段作默认；校验数组 `DIMENSIONS` / `MEASURES` / `LATENCY_TRENDS` 以偏好联合类型标注，选项与类型漂移会被编译期拦住。
- `src/ui/analytics/AnalyticsDashboardPage.tsx`、`src/ui/analytics/UsageAnalyticsPage.tsx`：删除本地类型与默认值定义，继续 re-export 这些类型供 `StudioPageOutlet` 与测试使用；用量页 fallback 改用 `defaultUsagePreferences()`。
- `src/ui/analytics/AnalyticsShared.tsx`：新增 `AnalyticsLatencyRow`、`AnalyticsLatencyHeaders`、`AnalyticsLatencyCells`，仪表盘“模型耗时”与“端点耗时”两张表共用同一份排序表头与 11 个指标单元格。
- 行为不变：DOM、aria、`title` 样本提示与默认偏好逐项一致。净减 80 行（+130 / −210，不含新模块）。

## 2027-01-01 · 档案选择原因标签共享（Round 133）

`selectionReasonLabel`（`PrimarySelectionReason` → 中文标签）在服务端 `openai-proxy-shared.ts` 与前端 `ConfigPreviewPanel.tsx` 各写了一份逐字相同的 switch（8 个原因 + `默认`）。本轮把它收到 `src/shared/route-meta.ts`，前后端共用同一份标签表。

- `src/shared/route-meta.ts`：新增 `SELECTION_REASON_LABELS`（8 个 `PrimarySelectionReason` 的标签）与 `selectionReasonLabel(reason)`（`undefined` 或未知值返回 `默认`）。
- `src/server/openai-proxy-shared.ts`：删除本地 `selectionReasonLabel` 与不再使用的 `PrimarySelectionReason` import。
- `src/server/openai-proxy-primary.ts`、`src/server/openai-proxy-compact.ts`：改为从 `../shared/route-meta.js` 导入 `selectionReasonLabel`。
- `src/ui/config/ConfigPreviewPanel.tsx`：删除本地副本，从 `../../shared/route-meta.js` 导入。
- 测试：新增 `test/route-meta-labels.test.ts`（8 个原因逐项标签、`undefined` 与未知值回退 `默认`）。
- 行为不变：文案、`默认` 回退与调用点一致；Claude 密钥池的 `claudeKeyReasonLabel` 与前端 `keySelectionReasonLabel` 文案有意不同（日志长描述 vs 预览短标签），保持各自实现。

## 2027-01-01 · 协议响应转换构造共享（Round 132）

五个跨协议响应转换入口各自重复同一段 20 余行模板：`ensureIdentityEncoding` → `translatedHeaders` → 读上游 `content-type`，SSE 响应改写 `content-type` 并返回 `{ stream, responseHeaders, streamProtocol }`，其余走 `bufferedJsonTransform`。本轮把该模板收进 `protocol-stream-shared.ts` 的 `sseOrBufferedResponseTransform`，五个入口只保留各自的流工厂与 JSON 转换函数。

- `src/server/protocol-stream-shared.ts`：新增 `sseOrBufferedResponseTransform(status, headers, { streamProtocol, stream, convert })`（`stream: () => Duplex`，仅在确认 SSE 响应时调用，与原实现一样延迟创建流；非 SSE 走 `bufferedJsonTransform`）。
- `src/server/protocol-stream-anthropic.ts`：`createAnthropicToResponsesResponseTransform` 与 `createAnthropicToResponsesCompactionResponseTransform` 改用共享 helper；清理不再使用的 `bufferedJsonTransform` / `ensureIdentityEncoding` / `translatedHeaders` / `headerText` import。
- `src/server/protocol-stream-responses-to-anthropic.ts`：`createResponsesToAnthropicResponseTransform` 改用 helper；清理不再使用的 `headerText` import。
- `src/server/protocol-stream-chat.ts`：`createChatToResponsesResponseTransform` 与 `createChatToAnthropicResponseTransform`（流为 `composeTransforms(createChatToResponsesStream(), createResponsesToAnthropicStream())`）改用 helper。
- 行为不变：SSE 判定、`content-type` 改写值、`streamProtocol` 与 `bufferedJsonTransform` 的 `convert` 回调逐项一致；`createOpenAiInputTokensToAnthropicResponseTransform`（仅缓冲 JSON）与 Chat compaction（按 `stream` 参数决定成帧）形状不同，保持原样。净减 32 行（+59 / −91）。

## 2027-01-01 · Studio 浏览器小工具共享（Round 131）

Studio 前端有几组小函数在两个模块里各写一份：hash 页面名与查询串解析、`document` 可见性订阅与快照、带 try/catch 的 `localStorage` 访问，以及上游地址 host 展示标签 `hostLabel`。本轮把这些收到共享模块或既有 config helper，行为与文案不变。

- 新增 `src/ui/shared/hash-query.ts`（`hashPage` / `hashQuery`）：`analytics-url.ts`、`log-filter-url.ts`（含 `logFilterHash` / `withOpenLogIdHash` 的页面名）与 `routing.ts`（`detectPageFromLocation`）改用共享实现。
- 新增 `src/ui/shared/document-visibility.ts`（`subscribeDocumentVisibility` / `isDocumentVisible`）：`analytics-data.ts` 与 `useStudioPageModels.ts` 的 `useSyncExternalStore` 改用它（各自的服务端快照 `() => false` 与 `readServerVisibility` 保留）；`DashboardLiveRequests.tsx` 改用 `subscribeDocumentVisibility` 注册与清理。
- 新增 `src/ui/shared/storage.ts`（`StorageLike` / `defaultStorage`）：`log-views.ts` 与 `log-sample-prefs.ts` 删除本地副本。
- `hostLabel` 移到 `src/ui/config/profile-utils.ts` 并导出；`config-import-summary.ts` 与 `RouteConfigPanel.tsx` 删除本地副本改为导入。
- 行为不变；`formatBytes` 两处单位/精度不同（KB/MB 与 KiB/MiB）有意保留。

## 2027-01-01 · 日志查询参数解析共享（Round 130）

`GET /api/logs/recent` 与 `GET /api/logs/stats` 的查询参数读取此前把同一种校验各写一遍：8 段“正整数安全整数”校验（min/max 耗时、首响应、首响应后、生成速度），以及 6 段“可选字符串，空串表示未标注组，超过 8192 字符返回 400”（`response_model` / `key_name` / `profile_id` / drilldown `model` / stats `profile_id` 与 `model`）。本轮收进两个本地 helper，错误文案与状态码逐项不变。

- `src/server/api-log-routes.ts`：
  - `readNullableStringParam(params, name, tooLongMessage)`：缺省 → `undefined`，空串 → `null`，超长 → 400；`readLogPageQuery` 的 `response_model` / `key_name` / `profile_id` / drilldown `model` 与 `readLogStatsQuery` 的 `profile_id` / `model` 改用它。
  - `readPositiveSafeIntegerParam(params, name)`：缺省 → `undefined`，非十进制安全整数或 `< 1` → 400（`Log ${name} must be a positive safe integer.`）；`readLogPageQuery` 的 8 个 min/max 延迟与速度参数改用它。
  - 净减 51 行（+50 / −101）；错误消息、参数默认值与返回字段不变。

## 2027-01-01 · 日志统计分位查询单次扫描（Round 129）

日志统计快照此前按指标逐个查分位数：范围汇总 4 条、模型 4 条、端点 4 条、趋势 4 条，加上概览与上一周期的汇总，一次带概览的仪表盘统计请求要重复扫描同一时间范围约 24 次；四条“最慢请求”查询也各写一份相同 SQL。本轮把每种形状的四项指标合进一条查询（过滤后的行只物化一次），并把四条最慢查询收成一个表驱动的函数。

- `src/server/logger-analytics.ts`：
  - `readRangePercentiles(db, options)`：一条 `WITH base AS MATERIALIZED … ranked AS (4 分支 UNION ALL) … GROUP BY metric` 查询同时算出总耗时 / 首响应 / 首响应后 / 生成速度的 P50、P95 与样本量（`PERCENTILE_BASE_SQL` 四列、`PERCENTILE_VALID_SQL` 各列有效条件、`PERCENTILE_RANK_SQL` 沿用 `CAST(row_count * 0.50/0.95 + 0.999999 AS INTEGER)`），替代原先每列一条的 `readPercentiles`。
  - `readPartitionedPercentiles(db, options, partitionSql)`：模型（`LOG_EFFECTIVE_MODEL_SQL`）与端点（`LOG_DISPLAY_ENDPOINT_SQL`）各一条查询返回四项指标的 `Map<string | null, PercentileSet>`，替代 `readModelPercentiles` / `readEndpointPercentiles`。
  - `readTrendPercentiles(db, options, calendar)`：一条查询同时产出 UTC 小时与（带 `calendar_tz` 时）日历日的四项趋势分位（`calendar.offsetSql` 参数仍先于范围参数绑定）。
  - `readSlowestRequests(db, options, kind)`：`duration` / `first_token` / `post_first_token` / `generation` 四种最慢列表共用同一查询模板（`SLOWEST_QUERIES` 表驱动列、有效条件、排序方向；`generation` 额外返回 `generation_tps`），替代三个独立包装。
  - 查询数：完整快照的分位查询 16 → 4；带概览与上一周期的仪表盘统计请求约 24 → 6；用量视图趋势分位 4 → 1。返回值、样本量与分位口径逐项不变。
- 测试：新增 `test/logger-analytics-percentiles.test.ts`（8 条合成日志手算范围 / 模型 / 端点 / 小时与日趋势的四项分位与样本量、无效首响应后尾值与生成样本的排除、四条最慢列表的顺序与字段）。

## 2027-01-01 · 代理失败收尾与轨迹记录共享（Round 128）

三条代理路径（OpenAI primary / compact、Claude）的 catch 块各自重复同一段本地拒绝响应（`Retry-After` + 结构化 `error` / 已发送响应头时断开流）与状态映射，两条 OpenAI 路径的 `recovery_attempt` 与三条路径的 `upstream_result` 轨迹也在各自拼装。本轮把这些收进共享 helper，行为逐项不变。

- `src/server/local-rejection.ts`：新增 `localRejectionStatus(error)`（`ConfigError` → `status ?? 400`、`ProtocolConversionError` → `status`、`RequestBodyTooLargeError` → `413`，其余返回 `null`）。
- `src/server/openai-proxy-transaction.ts`：新增 `sendLocalRejection(state, res, error, requestId)`（未发送响应头时设置 `Retry-After` 并写结构化 JSON 且更新 `clientResponse*`，已发送时 `res.destroy`）。
- `src/server/decision-trace.ts`：新增 `traceUpstreamResult(trace, result, streamOutcome)` 与 `traceRecoveryAttempts(trace, attempts)`。
- 三个代理改用上述 helper 并清理不再使用的 import；状态码、响应头、错误体与轨迹事件（含 detail 键）逐项不变。
- 测试：`test/decision-trace.test.ts` 新增共享轨迹 helper 用例；新增 `test/local-rejection.test.ts`（状态映射、`Retry-After` 与结构化错误、已发送响应头时断开流）。

## 2027-01-01 · Studio 筛选控件与摘要共享（Round 127）

Studio 的筛选栏在两个分析页（仪表盘 / 用量）与两个日志页（请求日志 / 样本概览）之间各复制了一份：五组分析筛选控件与范围提示、快捷时间预设 / 日期选择 / 只看错误开关 / 通道与状态下拉、高级筛选标签数组，以及抓包与 SQLite 正文查看器的 roving tabindex 标签条。本轮把这些收进共享组件与 helper，DOM、aria 与文案保持不变。

- 分析筛选（`src/ui/analytics/AnalyticsFilters.tsx` 新增）：`resolveAnalyticsScope`（过滤字段 → `statsRoute/statsScene/statsStatus/statsModel/statsProfile` 与 UI 取值）、`analyticsScopeHint`（仪表盘原有的“仅统计 … · 下钻日志自动带上筛选”文案逻辑）、`AnalyticsScopeFilters`（通道/状态/响应模型/Claude 场景/档案五个控件，`routeFieldClassName` 区分两页的通道字段包装类）。`AnalyticsDashboardPage` 与 `UsageAnalyticsPage` 改用共享组件；用量页筛选栏在有范围时也显示同一提示（此前只有仪表盘显示）。
- 日志筛选（`src/ui/logs/LogFilterControls.tsx`、`src/ui/logs/log-filter-summary.ts` 新增）：`LogTimePresetButtons`、`LogDateRangeFilter`、`LogErrorFilterToggle`、`LogRouteStatusSelects` 供 `LogsPage` 与 `LogSamplesPage` 共用；`logAdvancedFilterLabels` 统一高级筛选标签（两页各自的 drilldown / 搜索 / 上游前缀仍由页面按原顺序组合，文案不变）。
- 查看器标签条（`src/ui/logs/LogCaptureTabs.tsx` 新增）：`LogCaptureViewer` 与 `LogStoredBodyViewer` 共用同一 roving tabindex 标签条（Arrow/Home/End 切换并移动焦点）。
- 测试：新增 `test/ui-analytics-filters.test.ts`（范围解析与提示文案）与 `test/log-filter-summary.test.ts`（高级筛选标签顺序、未知模型/未标注凭据/未记录档案分组与缺失档案回退）；既有 62 个相关 UI 测试文件不改断言通过。

## 2027-01-01 · 两个密钥池共用选择策略（Round 126）

Codex `PrimaryFailoverState` 与 Claude `ClaudeKeyPoolState` 的选择算法此前各写一份：Codex 按 order / in-flight / 最近历史 / active 加权评分并在 top-K 窗口内加权抽取，Claude 只按顺序取最早（`fill_first`）或并列均分盲抽（`spread`）。本轮把选择算法收到共享调度核心，两个池只保留各自进入候选集的规则、绑定查找与公开原因词汇。

- 共享选择核心（`src/server/credential-scheduling.ts` 扩充）：
  - `CredentialCandidate` 视图（id / group / order / priority / active / blockedUntil / rateLimitUntil / stickyOnly / health）与 `selectCredentialCandidate(candidates, { stickyId, now, random })`：可用绑定凭据优先（sticky-only 仍放行）→ 可用且非 sticky-only 的候选按 `group` 取最高优先级层 → `credentialCandidateScore` 排序 → top-K（前 7 名且与最高分相差 ≤100）加权随机 → 全阻塞时 `firstRecoveringCandidate` 最早解封（+2 秒抖动）。返回 `outcome`：`sticky` / `priority` / `recovering`。
  - `credentialCandidateScore`：`10_000 - order*500 - inFlight*80 - historyPenalty + active*1_000`（历史惩罚：transient*40、错误率权重 60、首响应延迟 ≤200，仅在最后一次有效结果后 60 秒内生效）；权重 `score - minScore + 1`，判桶改为严格 `< 0`，等权时与 `floor(random * n)` 一致。
  - `credentialCandidateUsable`、`credentialSkipReason`（本地限流窗口先于健康状态）与 `firstRecoveringCandidate` 一并收在此模块（`primary-failover-health.ts` 不再导出后者）。
- 两个池改用共享选择（`src/server/primary-failover.ts`、`src/server/claude-key-pool.ts`）：删除 `scoreCandidate` / `usableCandidate` / `isEligible` / `weightedChoice`（Codex）与 `rollAmong` / 独立排序（Claude）及冗余的 `isStickyOnly` / `isBlocked`；`candidateView` 负责把各自候选转成共享视图（Codex：`group = profileId`、`priority = keyPriority`、`active`、含模型冷却的 `blockedUntil`；Claude：单组、`priority`、`fill_first` 用索引顺序 / `spread` 共享 order 0）。对外原因词汇与跳过诊断逐项不变（Codex：`sticky` / `priority` / `recovering`；Claude：`session_pin` / `priority_fill` / `priority_spread` / `recovering` / `rotation_opt_out`）。
- 行为变化：Claude `spread` 从并列均分盲抽改为与 Codex 相同的加权抽取（in-flight 少的、最近历史干净的 key 权重更高；等权时仍均匀随机）；`fill_first` 的顺序差 500 分仍压过 100 分窗口，除非第一把多出 ≥7 个在途请求或历史惩罚差超过 400 分。`test/affinity-overlap.test.ts` 的 Claude spread 用例把 roll 从 0.999 改为 0.5（原值在加权抽取下落在在途 key 的尾权重上，0.5 在旧、新实现下都命中空闲 key）。
- 测试：`test/credential-scheduling.test.ts` 新增选择策略单测（sticky 放行与阻塞回落、分组优先级层、top-K 窗口与加权抽取、历史惩罚过期与最早解封、跳过原因推导、评分权重）；`test/claude-key-pool.test.ts` 新增 spread 按 in-flight 负载抽取的用例。

## 2027-01-01 · 本地拒绝响应统一（Round 125）

三个代理（OpenAI primary / compact、Claude）的本地拒绝响应此前各有一份 instanceof 链：准入/限流错误的 `Retry-After` 与 `ProviderStateRecoveryUnavailableError` / `AdmissionError` / `KeyRateLimitError` / `ModelAccessDeniedError` / `UnsupportedClientProtocolError` 的结构化 `error` 对象。本轮收到一个模块，三个代理共用同一契约。

- 新增 `src/server/local-rejection.ts`：`localRejectionRetryAfter(error)`（`AdmissionError` → `admission_closed` 为 `"5"` 其余 `"1"`；`KeyRateLimitError` → `retryAfterSeconds`）与 `localRejectionError(error, errorSummary)`（`ProviderStateRecoveryUnavailableError` / `ModelAccessDeniedError` → `invalid_request_error` + `code`；`AdmissionError` / `KeyRateLimitError` → `type` + `code`；`UnsupportedClientProtocolError` → `invalid_request_error` + `unsupported_protocol`；其余返回纯字符串摘要）。
- `src/server/openai-proxy-primary.ts`、`src/server/openai-proxy-compact.ts`、`src/server/claude-proxy.ts` 的 catch 块改为调用同一组 helper，并清理不再使用的 import。响应状态码、`Retry-After` 与 `error` 结构逐项不变（Compact 路径不抛出的两类错误仍由同一 helper 覆盖）。

## 2027-01-01 · 共享凭据调度核心与抓包原子发布（Round 124）

Codex Primary 与 Claude 密钥池此前各自维护一份相同的凭据调度语义（14 字段健康记录、五态推导、8 个跳过原因码、`AdmissionGate + KeyRateLimiter + epoch` 闸门接线），117–123 轮的准入、限流与跳过诊断都写了两遍。本轮把共享部分收进一个模块，两个池只保留各自的选择策略；抓包文件改为临时文件 + `rename` 原子发布，消除场景测试轮询读到半写文件的偶发失败。

- 共享凭据调度核心（`src/server/credential-scheduling.ts` 新增）：
  - `CredentialHealth` 健康记录、`createCredentialHealth()`、`credentialHealthState(health, now)` 五态推导（`quarantined > cooling > rate_limited > sticky_only > healthy`）。
  - `CredentialGate` 封装 `AdmissionGate` + `KeyRateLimiter` + epoch：`epoch` / `invalidate()`（+epoch 并唤醒）/ `wake()`（仅唤醒）/ `close()` / `pending()` / `notify()` / `acquire()` / `retryAfterMs()` / `consume()` / `status()`。
- 共享跳过原因词汇（`src/shared/selection-skip.ts`）：新增 `SelectionSkipReason` 联合类型，`SELECTION_SKIP_REASON_LABELS` 以其为键；`PrimarySelectionSkipReason`（`src/server/primary-failover-types.ts`）与 `ClaudeSelectionSkipReason`（`src/server/claude-key-pool.ts`）改为别名。
- 两个池改用共享核心（`src/server/primary-failover.ts`、`src/server/primary-failover-health.ts`、`src/server/claude-key-pool.ts`）：`ProfileHealth extends CredentialHealth`（只追加 `emptyStreamFailures`、`modelIncompatibleFailuresByModel`、`modelCooldowns`），Claude 直接使用该记录；删除 `candidateHealthState` / `claudeKeyState` 与各自的 `admission` / `rateLimiter` / `admissionEpoch` 字段，统一走 `gate: CredentialGate`；`preview`/`reconcile` 的候选集变化仍用 `gate.wake()`（不递增 epoch）。行为、阈值与跳过原因不变。
- 抓包原子发布（`src/server/debug-capture.ts`、`test/helpers/server-test-capture.ts`）：`DebugCaptureWriter.write` 先写 `${absolutePath}.tmp` 再 `rename`（失败清理临时文件），`.tmp` 不匹配受管文件名正则，清理扫描与读取忽略；测试轮询助手 `readCaptureRecords` 只读 `.json` 文件名。
- 测试：新增 `test/credential-scheduling.test.ts`（状态推导优先级与过期回落、gate epoch、限流窗口 `consume/retryAfterMs/status`）；既有 49 个池相关测试与 7 个抓包测试不改断言通过。

## 2027-01-01 · 选钥跳过诊断在试算与时间线可读化（Round 123）

`skipped` 跳过诊断从原始字符串升级为可读输出：路由试算 API 与可分享摘要包含 `skipped` 候选列表，配置页试算面板显示 `跳过候选` 标签；日志决策时间线把 `skipped` 渲染为中文可读行，并将 `PrimarySelectionSkip` 补充实际 `keyId`。

- 共享类型与标签（`src/shared/types.ts`、`src/shared/selection-skip.ts` 新增）：
  - 新增 `RoutePreviewSkippedCandidate { key_id, key_label, reason }` 与 `RoutePreviewResponse.skipped`；新增 `SELECTION_SKIP_REASON_LABELS`、`selectionSkipReasonLabel` 与 `formatSkippedTraceDetail`（把 `label:reason, ...` 转为 `label（中文原因）`）。
  - `PrimarySelectionSkip` 新增 `keyId`（`keyId` 为池内实际密钥 ID，`candidateId` 仍为复合候选 ID）；Primary/Compact 轨迹在无标签时回退到 `keyId`。
- 路由试算（`src/server/claude-key-pool.ts`、`src/server/api-runtime-routes.ts`、`src/ui/config/route-preview-summary.ts`、`src/ui/config/ConfigPreviewPanel.tsx`）：
  - `ClaudeKeyPoolState.previewKey` 返回 `skipped`（与 `select` 相同的模型访问/轮转退出/限流/健康/粘性跳过诊断）。
  - `/api/test-route` 对 Codex 自动选钥与 Claude 池预览输出 `skipped`；配置页试算面板新增“跳过候选”行，显示 `label · 中文原因` 标签；可分享摘要仅在存在跳过候选时包含 `skipped` 数组（保持原有无跳过摘要结构不变）。
- 日志时间线（`src/ui/logs/LogDecisionTimeline.tsx`、`src/ui/styles/app/logs.css`）：
  - 当轨迹 detail 含 `skipped` 字符串时，在事件摘要下方渲染 `跳过候选：label（中文原因）...` 行，并保留“查看字段”原始值；新增 `.decision-event-skipped` 样式。
- 测试：`test/rate-limit.test.ts`（`keyId` 字段）、`test/server-rate-limit.scenarios.ts`（Codex/Claude `/api/test-route` 预览 `skipped`）、`test/ui-route-preview.test.ts`（试算面板与摘要 `skipped`）、`test/ui-rate-limit.test.tsx`（时间线可读跳过行）。

## 2027-01-01 · 选钥跳过原因与健康摘要限流感知（Round 122）

自动选钥现在把被硬排除的候选及原因写入决策轨迹 `profile_selected` / `key_selected` 的 `skipped` 字段；健康页摘要同步识别本地速率窗口已满，主路由“可接新流量”不再计入满窗口候选，并显示 `速率窗口已满 N 个/把`。

- Primary 选钥诊断（`src/server/primary-failover-types.ts`、`src/server/primary-failover.ts`）：
  - 新增 `PrimarySelectionSkipReason`（`local_rate_limited` / `model_access` / `rotation_opt_out` / `cooling` / `quarantined` / `rate_limited` / `sticky_only` / `model_cooldown`）与 `PrimarySelectionSkip`；`PrimaryRouteSelection` 增加可选 `skipped`。
  - 自动调度分支在选定候选后，为其余候选计算硬跳过原因（模型访问拒绝、轮转退出、本地限流、健康冷却/隔离/上游限流/粘性保留、模型冷却）；仅被选候选或仅因优先级落选不入列；固定/强制/运行时分支不产生跳过诊断。
  - `openai-proxy-primary.ts` 与 `openai-proxy-compact.ts` 的 `profile_selected` 轨迹 detail 写入 `skipped: "label:reason, ..."`。
- Claude 选钥诊断（`src/server/claude-key-pool.ts`、`src/server/claude-proxy.ts`）：
  - 新增 `ClaudeSelectionSkipReason` 与 `ClaudeSelectionSkip`；`ClaudeKeySelection` 增加可选 `skipped`。
  - `chooseEntry` 计算受限候选（本地限流、隔离、冷却、上游限流、粘性保留），`preChoiceSkips` 补充模型访问拒绝与 `rotation_opt_out` 固定后其余密钥的跳过原因；`selectAdmitted` 预留后保留跳过诊断；`key_selected` 轨迹 detail 写入 `skipped`。
- 健康摘要（`HealthPrimaryFailoverSection.tsx`、`HealthClaudeSchedulingSection.tsx`）：
  - Primary“可接新流量”排除 `rate_limit_usage.remaining === 0` 的候选；两处摘要在有满窗口候选时显示 `速率窗口已满 N 个/把`。
- 测试：`test/rate-limit.test.ts`（Primary/Claude 跳过诊断断言）、`test/server-rate-limit.scenarios.ts`（日志 `profile_selected` / `key_selected` 的 `skipped` 字段）、`test/ui-health-primary-failover.test.tsx` 与 `test/ui-health-claude-scheduling.test.tsx`（摘要限流计数与可接新流量）。

## 2027-01-01 · 速率限制接入自动选钥与健康窗口状态（Round 121）

本地速率限制从“单键拒绝”升级为池内调度约束：自动选钥跳过窗口已满的密钥，优先使用同池仍有余量的密钥；粘性/会话固定密钥限流时临时改选，窗口恢复后回到粘性规则；固定/强制档案与单密钥运行时保持固定目标。健康快照新增 `rate_limit_usage` 窗口占用，健康页同步显示窗口已用量；准入请求在窗口已满时立即拒绝，不再排队等待。

- 限流器（`src/server/rate-limit.ts`）：
  - `KeyRateLimiter` 新增非消费检查 `retryAfterMs` 与只读窗口占用 `status`（`used` / `remaining` / `resetAt`），`consume` 复用同一过期裁剪逻辑。
- Primary 自动选钥（`src/server/primary-failover.ts`）：
  - `isEligible` 纳入本地速率窗口检查，自动调度与粘性选择跳过窗口已满的候选；`selectCandidate` 全候选受限时按健康冷却与速率恢复时间的较大值选择最早恢复候选并返回 429。
  - `admitSelection` 在进入准入等待前先检查速率窗口，已满立即抛出 `KeyRateLimitError`，不占用队列；快照候选在配置 `rate_limit` 时输出 `rate_limit_usage`（`reset_at` 为墙钟 ISO 或 `null`）。
  - 固定档案、强制档案与运行时无档案路径保持固定目标，超限直接 429。
- Claude 选钥（`src/server/claude-key-pool.ts`）：
  - `chooseEntry` 的粘性分支与候选排序纳入 `rateLimitUntil`，优先选择未满密钥；全部受限时按健康阻塞与速率恢复时间选择最早恢复密钥；`rotation_opt_out` 固定选择不变。
  - `selectAdmitted` 在进入准入等待前检查速率窗口，已满立即发出 `rate_limited` 事件并抛出 `KeyRateLimitError`；快照密钥输出 `rate_limit_usage`。
- 健康 UI（`HealthPrimaryFailoverSection.tsx`、`HealthClaudeSchedulingSection.tsx`）：
  - 速率摘要追加窗口占用：`速率 X 次 / Yms · 窗口 U/X`，`remaining === 0` 时追加 `已满`。
- 测试：`test/rate-limit.test.ts` 扩展限流器状态、Primary/Claude 多键自动改选、粘性改选、固定/强制不切换、全限流最早恢复与准入队列跳过用例；`test/server-rate-limit.scenarios.ts` 新增 Codex 档案与 Claude 池双键 200/200/429 故障转移场景；`test/ui-health-primary-failover.test.tsx` 与 `test/ui-health-claude-scheduling.test.tsx` 新增窗口占用显示断言。

## 2027-01-01 · 池内密钥本地速率限制（`rate_limit`，Round 120）

池内密钥（`api_keys[]`）新增可选本地滑动窗口速率限制 `rate_limit: { max_requests, window_ms }`（缺省关闭）：超限请求在预留前直接本地返回 HTTP 429 `rate_limit_exceeded`，附带按窗口计算的 `Retry-After`，不发送上游、不占用并发准入、不更新密钥健康；健康快照、健康页、配置编辑器与决策轨迹同步可见。

- 共享类型与配置合同（`src/shared/types.ts`、`src/shared/rate-limit.ts` 新增、`config-runtime.ts`、`config-import-validation.ts`、`config-public.ts`、`config-backup-diff.ts`、`config-profile-scope.ts`）：
  - 新增 `KeyRateLimitPolicy`（`max_requests` 1–100000、`window_ms` 1000–3600000 的整数），`UpstreamApiKey`、`PublicApiKeyEntry`、`PrimaryFailoverCandidateHealth`、`HealthClaudeKey` 增加可选 `rate_limit`。
  - `validateKeyRateLimit` / `cloneKeyRateLimit` / `readKeyRateLimit` 校验并在 `mergeApiKeys` 中省略保留、`null` 清除、对象整体替换；导入容器校验数值类型；公开配置与备份差异输出速率摘要（不含密钥）；跨作用域复制深拷贝。
- 限流器与执行层（`src/server/rate-limit.ts` 新增、`rate-limit-trace.ts` 新增、`primary-failover.ts`、`primary-failover-types.ts`、`primary-failover-candidates.ts`、`claude-key-pool.ts`、`openai-proxy-primary.ts`、`openai-proxy-compact.ts`、`claude-proxy.ts`）：
  - `KeyRateLimiter` 以候选实例对象为键维护滑动窗口时间戳，同步 `consume`；`KeyRateLimitError`（`ConfigError` 子类，429，`code: "rate_limit_exceeded"`，`type: "rate_limit_error"`，`retryAfterSeconds`）。
  - Primary 候选与选择携带 `keyRateLimit`；`reserveSelection` 在预留 `inFlight` 前消费，`admitSelection` 的运行时准入在 `tryReserve` 内先消费再增加 `inFlight`；运行时无档案分支复用 `runtimeAdmission` 实例；被拒绝时 `forcedProfileId`、`inFlight` 与粘性均不变。
  - Claude 池在 `reserve` 内先消费再增加 `inFlight`；`selectAdmitted` 的 `onAdmissionEvent` 新增 `rate_limited` 事件；无准入路径与准入路径都发出该事件。
  - 三个代理捕获 `KeyRateLimitError`，记录 `credential` 阶段 `rate_limit_rejected` 轨迹事件（detail 含 `key_id` / `key_label` / `max_requests` / `window_ms` / `retry_after_ms`），响应设置 `Retry-After` 与结构化 `{ type: "rate_limit_error", code: "rate_limit_exceeded", message }`；`LogDecisionTimeline` 将其标为失败步骤。
- 健康与配置 UI（`HealthPrimaryFailoverSection.tsx`、`HealthClaudeSchedulingSection.tsx`、`src/ui/config/types.ts`、`rate-limit-form.ts` 新增、`RateLimitEditor.tsx` 新增、`ApiKeyPoolEditor.tsx`、`config-form-state.ts`、`styles/app/config.css`）：
  - 健康快照候选/密钥在配置速率限制时输出 `rate_limit` 策略，健康页显示 `速率 X 次 / Yms`。
  - 密钥展开项新增“速率限制”开关与两个数值输入（默认 60 次 / 60000ms），加载、脏检查、标签、patch、回放与折叠行徽标 `速率 x/yms` 全链路支持。
- 测试：`test/rate-limit.test.ts`（限流器、Primary/Claude 候选、运行时、准入与无泄漏）、`test/rate-limit-config.test.ts`（校验/合并/清除/公开/备份差异/跨作用域）、`test/server-rate-limit.scenarios.ts`（Codex 档案/运行时与 Claude 的 429、`Retry-After`、健康、日志类别与轨迹、窗口恢复）、`test/ui-rate-limit.test.tsx`（表单、编辑器、徽标与时间线失败样式）。

## 2027-01-01 · 统一请求结果分类（`result_category`，Round 119）

Primary、Compact 与 Claude 路由共享统一语义结果分类，请求日志持久化 `result_category`，日志筛选/详情/诊断导出与仪表盘结果类别面板全链路消费。

- 共享分类与密钥池统一（`src/shared/types.ts`、`src/shared/result-category.ts` 新增、`src/server/result-category.ts` 新增、`primary-failover-types.ts`、`primary-failover-result.ts`、`claude-key-pool.ts`）：
  - 新增 `RequestResultCategory`（`success` / `client_cancel` / `auth` / `quota` / `rate_limit` / `model_incompatible` / `request_shape` / `transient`）及标签、枚举校验；`PrimaryResultCategory` 改为别名。
  - `classifyRequestResult` 成为统一分类所有者；`classifyPrimaryRouteResult` 委托它（未分类 4xx 默认 `transient`），Claude 池 `recordResult` 改用同一分类并传 `unmatchedClientError: "request_shape"` 保留原池判定，两池冷却策略不变；本地 `model_not_available` 归入 `model_incompatible`。
- 日志持久化与 API（`logger-schema.ts`、`logger.ts`、`proxy-support.ts`、`openai-proxy-transaction.ts`、`logger-helpers.ts`、`logger-page.ts`、`api-log-routes.ts`）：
  - `request_logs` 新增可空 `result_category` 列（启动迁移、`RECENT_LOG_FIELDS`、插入语句与行映射；未知旧值读为 `null`）；`addLog` 用共享分类器计算并写入，`accountFailure` 从 transaction 透传。
  - `GET /api/logs/recent?result_category=` 精确筛选（空值选未记录，未知值 400），纳入 `buildWhereClause`、`readFilteredFacets` 与只读 worker 分流；搜索列包含 `result_category`。
- 日志与样本 UI（`log-filter-url.ts`、`log-feed-query.ts`、`log-utils.ts`、`useLogFeed.ts`、`useStudioPageModels.ts`、`StudioPageOutlet.tsx`、`LogsPage.tsx`、`LogDetailRow.tsx`、`LogMobileCard.tsx`、`LogSamplesPage.tsx`、`log-views.ts`、`log-diagnostics.ts`、`log-export.ts`）：
  - 日志“更多筛选”新增“结果类别”下拉、摘要、chip 与清除；支持 hash、保存视图、复制筛选链接、导出 filters、样本范围摘要与实时合并/重放匹配。
  - 日志详情把原“结果分类”改称“流结果”，新增“结果类别”显示与“筛同结果类别”；诊断 JSON 与 CSV 新增 `result_category` 列。
- 统计与仪表盘（`logger-analytics.ts`、`src/shared/types.ts`、`AnalyticsDashboardPage.tsx`）：
  - 完整统计新增 `by_result_category`（`LogResultCategoryBucket`，未知/旧值并入 `category: null`），用量视图 `Omit` 排除。
  - 仪表盘新增“结果类别”面板（与“错误摘要”并排），错误色条、点击按 `resultCategory` 下钻日志、支持 CSV 导出。
- 测试：`test/result-category.test.ts`（共享分类与策略选项）、`test/server-result-category.scenarios.ts`（Primary/Claude 分类落库与 API 筛选）、`test/logger.test.ts`（迁移与筛选）、`test/logger-analytics.test.ts`（`by_result_category`）、`test/server-admission.scenarios.ts`（准入日志类别）、`test/ui-result-category.test.tsx`（筛选/详情/导出）、`test/ui-analytics-breakdowns.test.tsx`（结果类别面板与 CSV）；更新统计 fixture 与筛选数量断言。

## 2027-01-01 · 准入可观测性与策略可见性（Round 118）

并发准入新增决策轨迹事件、`Retry-After` 响应头、健康快照策略字段与配置页密钥行策略徽标，便于解释请求为何等待、获准或被拒绝。

- 决策轨迹（`src/server/admission-trace.ts` 新增、`openai-proxy-primary.ts`、`openai-proxy-compact.ts`、`claude-key-pool.ts`、`claude-proxy.ts`）：
  - 新增 `traceAdmissionWaiting` / `traceAdmissionAdmitted` / `traceAdmissionStale` / `traceAdmissionRejected`，以 `credential` 阶段写入 `admission_waiting` / `admission_admitted` / `admission_stale` / `admission_rejected`，detail 含 `key_id` / `key_label` / `wait_ms`，等待事件含策略上限，拒绝事件含 `code` / `status`。
  - `ClaudeKeyPoolState.selectAdmitted` 新增可选 `onAdmissionEvent` 回调（waiting / admitted / stale / rejected）；主路由、compact 与 Claude 代理在等待循环中记录对应事件，配置失效的 `stale` 重选也留痕。
  - `LogDecisionTimeline` 将 `admission_rejected` 标记为失败步骤（`is-failure`）。
- 响应与健康（`openai-proxy-primary.ts`、`openai-proxy-compact.ts`、`claude-proxy.ts`、`primary-failover.ts`、`claude-key-pool.ts`、`src/shared/types.ts`、`HealthPrimaryFailoverSection.tsx`、`HealthClaudeSchedulingSection.tsx`）：
  - 准入错误响应新增 `Retry-After`：429（`admission_queue_full` / `admission_timeout`）为 `1`，503（`admission_closed`）为 `5`。
  - 健康快照 `PrimaryFailoverCandidateHealth` / `HealthClaudeKey` 在配置准入时携带 `admission` 策略副本；健康页显示 `准入 并发 X / 等待 Y / Zms`（与既有 `排队 N` 并列）。
- 配置 UI（`src/ui/config/ApiKeyPoolEditor.tsx`、`styles/app/config.css`）：
  - 折叠的池内密钥行新增策略摘要徽标：`覆盖 <model>`、`模型访问 允许/禁止 N`、`准入 x/y/zms`（未填数值显示 `?`），超长省略并带 title 说明。
- 测试：`test/server-admission.scenarios.ts` 扩展断言（429 `Retry-After`、健康 `admission`、日志 `decision_trace` 的 waiting/admitted/rejected 事件）、`test/ui-admission.test.tsx`（折叠行徽标、`admission_rejected` 失败样式）、`test/ui-health-primary-failover.test.tsx` 与 `test/ui-health-claude-scheduling.test.tsx`（排队与准入摘要显示）。

## 2027-01-01 · 池内密钥并发准入与有界等待（`admission`）

池内密钥（`api_keys[]`）新增可选本地并发准入 `admission: { max_in_flight, max_pending, max_wait_ms }`（缺省关闭，无硬上限与队列）：启用后按密钥实例限制并发、按 FIFO 有界等待，队列满/等待超时返回本地 HTTP 429（`admission_queue_full` / `admission_timeout`），服务关闭返回 503 `admission_closed`；等待时间计入请求总预算，配置变更与删除密钥唤醒等待者重新检查，健康页显示排队数。

- 共享类型与配置合同（`src/shared/types.ts`、`src/shared/admission.ts` 新增、`config-runtime.ts`、`config-import-validation.ts`、`config-public.ts`、`config-backup-diff.ts`、`config-profile-scope.ts`）：
  - 新增 `KeyAdmissionPolicy`，`UpstreamApiKey` 与 `PublicApiKeyEntry` 增加可选 `admission`；`validateKeyAdmission` / `readKeyAdmission` 校验 `max_in_flight` 1–1024、`max_pending` 0–1024、`max_wait_ms` 0–3600000 的整数，`mergeApiKeys` 省略保留、`null` 清除、对象整体替换，导入容器校验数值类型；公开配置与备份差异输出准入摘要，跨作用域复制深拷贝。
- 准入队列（`src/server/admission-queue.ts` 新增）：
  - `AdmissionGate` 以候选实例对象为键维护 FIFO 队列，容量读取实例自身活动数并在 `tryReserve` 内同步预留，保证并发不超过 `max_in_flight`；等待者受 `max_pending`、`max_wait_ms`、请求剩余预算、`AbortSignal`、配置失效与关闭约束。
  - `AdmissionError`（`ConfigError` 子类，429/503，`code` 为 `admission_queue_full` / `admission_timeout` / `admission_closed`，`type` 为 `rate_limit_error` / `server_error`）；客户端取消沿用 `UpstreamRequestError` `client_cancel`。
- 执行层（`primary-failover.ts`、`primary-failover-types.ts`、`primary-failover-candidates.ts`、`claude-key-pool.ts`、`openai-proxy-primary.ts`、`openai-proxy-compact.ts`、`claude-proxy.ts`、`api-config-routes.ts`、`server-lifecycle.ts`）：
  - Primary 候选与选择携带 `keyAdmission`；新增 `admitSelection`（等待并预留，配置失效返回 `stale`）、`invalidateAdmission`、`closeAdmission`、`pendingAdmission`，运行时候选为空时按首把启用密钥的准入策略建立实例级队列；`recordResult` 释放后唤醒队列。
  - Claude 池新增 `selectAdmitted`（逐条目准入策略、等待后预留、失效返回 `stale`）、`invalidateAdmission` / `closeAdmission` / `pendingAdmission`；`recordResult` 释放后唤醒队列；`reconcile` 变化时唤醒等待者。
  - 主路由、compact 与 Claude 代理在选择/预留之间加入等待循环：重新获取最新配置、重新预览/解析路由，预算按请求 `startedAt` 扣减；错误响应新增结构化 `admission_*`；配置广播触发两个池的 `invalidateAdmission`；服务关闭在等待连接前调用 `closeAdmission`，停止准入并拒绝等待者。
  - 健康快照 `PrimaryFailoverCandidateHealth` / `HealthClaudeKey` 新增 `queued`，健康页显示 `排队 N`。
- 配置 UI（`src/ui/config/types.ts`、`admission-form.ts` 新增、`AdmissionEditor.tsx` 新增、`ApiKeyPoolEditor.tsx`、`config-form-state.ts`、`styles/app/config.css`）：
  - `AdmissionFormState` 与 `admissionFromPolicy` / `admissionToPolicy` / `admissionPolicyKey`；密钥展开项新增“并发准入”开关与三个数值输入（默认 1 / 4 / 30000ms），加载/脏检查/标签/patch/`replayPoolEdits` 全链路支持。
- 测试：`test/admission-queue.test.ts`（9 个队列用例）、`test/admission-pools.test.ts`（7 个 Primary/Claude 池用例含运行时无档案与失效/关闭/预算）、`test/admission-config.test.ts`（2 个配置合同用例）、`test/ui-admission.test.tsx`（3 个表单与编辑器用例）、`test/server-admission.scenarios.ts`（4 个场景：OpenAI 档案/运行时/Claude 队列与满队列 429、超时、取消、健康 `queued`）。

## 2026-12-31 · 池内密钥模型覆盖（`model_override`）

池内密钥（`api_keys[]`）新增可选 `model_override` 作为该密钥的最终上游模型名：主路由、复用主路由的 compact、独立 compact 与 Claude 请求在选中该密钥时把上游请求体模型改写为覆盖值；模型访问策略按覆盖后的最终模型检查，候选过滤、粘性/固定冲突、路由试算与配置页编辑同步支持。

- 共享类型与配置合同（`src/shared/types.ts`、`config-runtime.ts`、`config-import-validation.ts`、`config-public.ts`、`config-backup-diff.ts`）：
  - `UpstreamApiKey` 与 `PublicApiKeyEntry` 新增可选 `model_override`；`validateApiKeys` 校验长度；`mergeApiKeys` 按条目 id 合并（省略保留、`null` 或空字符串清除、非字符串报 `api_keys[i].model_override must be a string.`）；导入容器校验标量默认值；公开配置输出覆盖值（不含密钥）并把首把启用密钥 `model_override` 纳入 `model_source_revision`；备份差异密钥池摘要输出“模型覆盖”。
- 服务端执行（`primary-failover-candidates.ts`、`primary-failover.ts`、`openai-proxy-plan.ts`、`routing.ts`、`claude-key-pool.ts`、`claude-proxy.ts`、`api-runtime-routes.ts`）：
  - Primary 候选把密钥覆盖写入 `primary.model_override`，并把候选 compact 设为 `model_mode: "custom"` + 覆盖值；候选过滤、粘性/固定冲突与 `runtimeModelAccessDenial` 均按覆盖后的有效模型判断。
  - `buildPrimaryOpenAiProxyPlan` 用“所选密钥覆盖 ?? 路由覆盖”生成模型改写配置；`buildCompactOpenAiProxyPlan` 按路由作用域首把启用密钥覆盖生成 compact 自定义覆盖；`previewRoute` 对 OpenAI 主路由与 compact 预览应用同一首把密钥覆盖，返回正确的 `target_model` / `body_rewritten`。
  - Claude 池 `select` / `previewKey` / `allowedEntriesForModel` 对每个池条目计算有效模型（`entry.model_override || 映射模型`），按“路由策略 + 该密钥策略”逐条检查，粘性/固定冲突使用覆盖后的模型；选择结果携带 `modelOverride`，代理据此改写 `targetModel`，试算 API 同步更新 `target_model` 与 `body_rewritten`。
- 配置 UI（`src/ui/config/types.ts`、`ApiKeyPoolEditor.tsx`、`config-form-state.ts`、`styles/app/config.css`）：
  - `FormKeyPoolEntry.modelOverride?`；池内密钥展开项新增“模型覆盖（可选）”输入框；`formFromConfig` 仅在有值时输出 `modelOverride`，`formToPatch` 在显式编辑后发送 trim 后的 `model_override`（空字符串清除），`replayPoolEdits` 与 `draftComparisonState` 纳入回放与脏检查。
- 测试：`test/model-access.test.ts`（新增 7 个用例：配置合并/清除/校验/公开配置、Primary 候选覆盖与策略/改写、粘性冲突、compact primary/split 规划、Claude 池覆盖选择/策略/冲突）、`test/server-model-access.scenarios.ts`（新增 2 个场景：OpenAI 主路由/compact/独立 compact 覆盖与拒绝、Claude 覆盖请求/试算/拒绝/公开配置）、`test/ui-model-access.test.tsx`（新增 1 个表单用例并扩展密钥池编辑器交互）。

## 2026-12-31 · 路由与密钥模型访问策略（`model_access`）

上游路由（`primary`、`compact`、`claude.primary`、`claude.compact`）与池内密钥（`api_keys[]`）新增可选本地模型访问策略 `model_access: { mode: "all" | "allowlist" | "denylist", models: string[] }`，按映射后的上游模型名精确过滤，路由与密钥策略取交集；被排除的模型请求在本地以 HTTP 400 `model_not_available` 拒绝，不发送上游、不更新密钥健康，粘性/固定候选冲突明确报告；路由试算、模型目录与配置页同步支持。

- 共享类型与规则（`src/shared/types.ts`、`src/shared/model-access.ts` 新增）：`ModelAccessMode`、`ModelAccessPolicy`；`UpstreamApiKey`、`UpstreamConfig`、`PublicApiKeyEntry`、`PublicUpstreamConfig`、`PublicCompactConfig` 增加可选 `model_access`；`PublicConfigProfile` 增加可选 `model_access` 摘要字段；`PrimarySelectionReason` 与 `ClaudeKeySelectionReason` 增加 `model_not_available`；`RoutePreviewResponse` 增加 `model_access_error`。共享函数 `modelAccessAllows`（缺省/空模型放行、精确匹配）、`modelAccessAllowsAll`（路由与密钥层交集，报告首个拒绝层）与 `modelAccessSummary`。
- 配置合同（`src/server/config-runtime.ts`、`config-import-validation.ts`、`config-public.ts`、`config-profile-scope.ts`、`config-backup-diff.ts`）：
  - `validateModelAccess` / `readModelAccess` 校验模式、`all` 必须空列表、`allowlist`/`denylist` 非空、精确模型名（去空白、拒绝重复/通配符/控制字符/超长、最多 128 项）；路由与 `api_keys[]` 条目均支持合并（省略保留、`null` 清除、对象整体替换）；导入容器校验畸形结构。
  - 公开配置输出路由与密钥策略（不含密钥），`model_source_revision` 纳入路由与首把启用密钥策略；档案跨作用域复制、提取与同步保留策略；备份/档案差异输出“模型访问”摘要。
- 服务端执行（`src/server/model-access.ts`、`primary-failover.ts`、`primary-failover-types.ts`、`primary-failover-candidates.ts`、`openai-proxy-plan.ts`、`openai-proxy-primary.ts`、`openai-proxy-compact.ts`、`claude-key-pool.ts`、`claude-proxy.ts`、`api-runtime-routes.ts`、`openai-models.ts`、`claude-models.ts`）：
  - 新增 `ModelAccessDeniedError`（`ConfigError` 子类，HTTP 400，`code: "model_not_available"`）；拒绝消息包含模型名、策略字段与允许/禁止列表，粘性/固定冲突附带 `refusing to switch away from ...`。
  - Primary 候选按每个候选映射模型（`deriveOpenAiModel`）与路由 `primary.model_access` + 候选密钥策略过滤；强制档案、固定当前档案、会话粘性候选被排除时返回冲突；无候选或无档案运行时按路由与首把密钥策略检查；`buildPrimaryOpenAiProxyPlan` 在规划阶段抛出拒绝，未发生上游尝试/占用/健康记录。
  - Compact 独立分流按 `compact.model_access` 与首把密钥策略检查，复用主路由的 compact 由主路由候选检查；`buildCompactOpenAiProxyPlan` 新增 `skipModelAccessCheck`（failover 已检查时跳过，避免丢失所选密钥策略）。
  - Claude 路由在 `claudeKeyPool.select` / `previewKey` 中检查 `claude.primary.model_access` 与密钥策略，过滤池内候选；会话粘性密钥、固定首个密钥被排除时报告冲突；代理在密钥选择前计算映射模型并传入，拒绝时返回结构化 400 错误。
  - 路由试算 API 返回 `model_access_error`（主路由选择原因、独立 compact、显式档案与 Claude 密钥预览）；`/api/openai/models` 与 `/api/claude/models` 按路由与首把密钥策略过滤模型列表；Proxy/Claude 错误响应新增结构化 `model_not_available`。
- 配置 UI（`src/ui/config/types.ts`、`model-access-form.ts`、`ModelAccessEditor.tsx`、`config-form-state.ts`、`RouteCredentialFields.tsx`、`ApiKeyPoolEditor.tsx`、`RouteConfigPanel.tsx`、`ConfigPreviewPanel.tsx`、`styles/app/config.css`）：
  - `ModelAccessFormState`（模式 + 每行/逗号分隔模型名），`modelAccessFromPolicy` / `modelAccessToPolicy` / `modelAccessPolicyKey`；草稿字段 `codexPrimaryModelAccess`、`codexCompactModelAccess`、`claudePrimaryModelAccess` 与池条目 `modelAccess`，纳入脏检查、改动分组标签、作用域档案字段与保存/导入回放（`replayPoolEdits`）。
  - 新增 `ModelAccessEditor`（开关 + 模式下拉 + 模型名 textarea，`all` 隐藏列表），渲染在三条路由连接区域与每个池内密钥展开项；`formToPatch` 输出 `model_access`（路由缺省发 `null` 清除，密钥条目仅在显式编辑后发送）。
  - 路由试算面板显示“模型访问”拒绝原因；主路由/Claude 选择原因与密钥原因标签新增 `model_not_available`。
- 测试：`test/model-access.test.ts`（新增 15 个用例：共享规则、配置合并/清除/校验/公开配置、Primary 候选过滤与冲突/运行时/规划抛错、Claude 池过滤/路由策略/粘性冲突/固定冲突）、`test/server-model-access.scenarios.ts`（新增 4 个场景：OpenAI 本地 400 不调上游与日志、试算与目录过滤、独立 compact 策略、Claude 路由与密钥池策略/试算/公开配置）、`test/ui-model-access.test.tsx`（新增 4 个用例：表单转换、加载/脏检查/标签/patch、路由与密钥编辑器交互）。

## 2026-12-31 · 样本概览快速筛选栏

样本概览页顶部新增与请求日志同款的快速筛选栏（搜索、通道 / 状态 / 响应模型下拉带分面计数、最近 15 分钟 / 1 小时 / 24 小时快捷时间、日期范围与“只看错误”），直接复用日志页的筛选状态、分面计数与 `#samples?…` 地址，无需返回请求日志即可缩小样本范围；通道 / 状态下拉选项构造抽为日志页与样本页共享的 `logRouteFilterOptions` / `logStatusFilterOptions`。

- 共享选项构造（`src/ui/logs/log-utils.ts`）：新增 `logRouteFilterOptions(counts)`（全部通道 + Codex 主路由 / Compact 压缩 / Claude 路由及计数）与 `logStatusFilterOptions(counts)`（全部 / 正常 / 错误及计数）；`LogsPage.tsx` 的通道 / 状态下拉改用同一实现。
- 样本概览（`src/ui/logs/LogSamplesPage.tsx`）：
  - `LogSamplesPageProps` 新增可选 `logCounts` / `statusCounts` / `modelCounts` 与 `onRouteFilterChange` / `onStatusFilterChange` / `onSearchFilterChange` / `onResponseModelFilterChange` / `onDrilldownChange`（`StudioPageOutlet` 已通过 `{...logsPage}` 传入）；仅在提供 `onDrilldownChange` 时渲染快速筛选栏，旧测试夹具不传这些回调时不渲染。
  - 快速筛选栏复用 `.logs-toolbar` 样式与响应式规则：搜索输入框、通道 / 状态 / 响应模型 `CustomSelect`（选项与计数来自日志分面，响应模型支持“全部响应模型 / 未识别模型 / 已选未出现模型”）、`LOG_TIME_PRESETS` 快捷时间按钮（当前窗口高亮）、`DateRangePicker` 日期范围与“只看错误 / 全部状态”切换；变更直接走 `useLogFeed` 的共享筛选状态并同步 `#samples?…` 地址。
  - 范围文案末尾改为“与请求日志共用筛选；更多高级筛选可返回请求日志调整。”
- 样式（`src/ui/styles/app/logs.css`、`src/ui/styles/app/responsive.css`）：`.log-samples-filters .logs-primary-filters .custom-select:last-child` 桌面最小宽度 150px；≤760px 时三个主筛选下拉按双列网格排布、响应模型整行并恢复 `min-width: 0`。
- 测试：`test/ui-log-samples-filters.test.tsx`（新增：未提供回调时不渲染筛选栏、搜索 / 通道 / 状态 / 响应模型下拉选项计数与回调、快捷时间高亮与点击、日期范围应用、只看错误切换、已激活筛选在栏内回显与范围文案）。

## 2026-12-31 · 日志页响应模型下拉与 `model_counts` 分面

`/api/logs/recent` 响应新增 `model_counts` 分面（按有效响应模型统计当前查询，忽略模型筛选本身、遵守其余条件）；日志页“更多筛选”新增“响应模型”下拉（全部响应模型含合计、各模型及请求数、未识别模型），已选但当前范围未出现的模型保留并标注，实时事件同步维护模型分面计数；`model_options` / `model_counts` 同数排序统一把未识别模型排在最后。

- 共享类型（`src/shared/types.ts`）：新增 `ModelLogCount { model: string | null; total: number }`；`RequestLogPage` 新增可选 `model_counts?: ModelLogCount[]`（旧服务端可省略）。
- 服务端（`src/server/logger-page.ts`）：
  - 快路径（无搜索 / 下钻 / 阈值等过滤）新增 `modelCounts(db, options)`：按 `route` / `status` / `host` 约束，`GROUP BY` 有效响应模型（`LOG_EFFECTIVE_MODEL_SQL`），`ORDER BY total DESC, model IS NULL, model ASC`。
  - 过滤路径 `readFilteredFacets` 增加第二个物化 CTE `model_matching`：沿用除 `response_model` 与下钻 `model` 之外的全部条件，再叠加 route / status / host 分面条件；UNION 增加 `'model'` 行，结果在 JS 侧按 `total` 降序、同数按模型名升序、未识别模型最后排序（复合 SELECT 的 ORDER BY 不能使用表达式）。
  - `/api/logs/stats` 的 `model_options` 与日志分面排序一致：`ORDER BY requests DESC, model IS NULL, model ASC`。
- 前端（`src/ui/logs/log-utils.ts`、`LogsPage.tsx`、`useLogFeed.ts`、`useStudioPageModels.ts`）：
  - `emptyLogPage` 增加 `model_counts: []`；`mergeLiveLogPage` 新增 `matchesModelCountScope`（忽略 `responseModelFilter` 与下钻 `model`）与 `incrementModelCounts`（`target_fallback` 取目标模型，按 `total` 降序、同数按模型名、未识别最后排序）。
  - `useLogFeed` 返回 `modelCounts: logPage.model_counts ?? []`，经 `useStudioPageModels` 传入 `LogsPage.modelCounts`。
  - 日志页“更多筛选 → 来源”组新增“响应模型”`CustomSelect`（“全部响应模型”带合计计数），选择/清除写入既有 `responseModelFilter` 与 URL `response_model=`。
  - 共享选项构造 `src/ui/shared/model-filter-options.ts`：`modelFilterSelectOptions(modelOptions, selected, countOf, allCount?)` 从 `AnalyticsShared.tsx` 抽出，仪表盘 / 用量页 / 日志页共用；支持可选合计计数。
- 测试：`test/log-page-reader.test.ts`（快路径与过滤路径的 `model_counts`、route/status/host、`responseModel` 与下钻模型不隐藏其他模型、搜索/阈值、未识别模型）、`test/server-logs.scenarios.ts`（`/api/logs/recent` 的 `model_counts`、`response_model=` 与 `status=error`）、`test/ui-log-model-facet.test.tsx`（新增：实时合并分面递增与模型过滤隔离、下拉选项计数与选择、chip 清除、未出现模型保留、未识别模型）、`test/ui-log-filter-toolbar.test.tsx`（高级筛选控件数 15 → 16）。

## 2026-12-31 · 仪表盘与用量页按响应模型筛选统计

`/api/logs/stats` 新增 `model` 筛选（空值选择未识别模型）；仪表盘与用量页筛选栏新增“响应模型”下拉（全部响应模型、当前范围各有效响应模型及请求数、未识别模型），统计查询、深链、提示与日志下钻都携带该筛选；统计响应新增 `model_options`。

- 共享类型（`src/shared/types.ts`）：`LogStatsSnapshot["range"]` 新增可选 `model?: string | null`；`LogStatsSnapshot` 新增可选 `model_options?: Array<{ model: string | null; requests: number }>`。
- 服务端（`src/server/logger-analytics.ts`、`src/server/api-log-routes.ts`）：
  - `StatsScopeInput` 增加 `model`；`statsScopeFilter` 以 `LOG_EFFECTIVE_MODEL_SQL` 追加 `IS NULL` / `= ?` 条件，覆盖汇总、趋势、分桶、直方图、最慢列表、`search_recovery`、`previous` 与 `overview`；`scopeOptions` 与 `common.range` 同步回显 `model`。
  - `readStatsSnapshot` 新增轻量聚合 `model_options`：忽略模型筛选本身、仍遵守时间范围与其他作用域，按请求数降序、同数按模型名升序，返回 `{ model, requests }`。
  - `GET /api/logs/stats` 解析 `model`（空值为 `null`，超长 >8192 返回 400 `logs stats model filter is too long.`）。
- 前端数据层与深链（`analytics-data.ts`、`analytics-url.ts`）：`fetchLogStats` 第 10 参数 `model`、`useLogStats` 选项/缓存键/依赖、`trendPeriodLogFilter` 携带 `model`；`#analytics` / `#usage` 读写 `model` 参数（`undefined` 省略、`null` 写空值）。
- 仪表盘与用量页（`AnalyticsShared.tsx`、`AnalyticsDashboardPage.tsx`、`UsageAnalyticsPage.tsx`、`CustomSelect.tsx`）：
  - 新增 `modelFilterSelectOptions`（全部响应模型 + 各模型及请求数 + 未识别模型；已选但当前范围未出现的模型保留并标注“当前范围未出现”）；`CustomSelect` 支持可选 `className`，模型下拉限宽 `analytics-model-filter`。
  - 两页筛选栏新增“响应模型”下拉；仪表盘提示与“历史范围”标题追加响应模型，提示与“查看该统计范围日志”按钮收进 `.analytics-filter-actions` 分组（窄行时一起换行），场景趋势下钻补齐 profile / status / model 作用域；用量页 `matchesSelectedRange`、分页 key 纳入模型，未加载时提示并禁用导出。
  - 样式：`.usage-filter-bar` 改为 flex-wrap 布局（日期范围占弹性槽位，其余控件按内容宽度换行），移除各断点的固定列网格；`.analytics-model-filter` 限宽 190px，窄屏恢复整行宽度。
- 测试：`test/ui-analytics-model-filter.test.tsx`（新增：仪表盘选择/提示/历史标题/未出现模型保留/下钻、用量页范围与导出、未识别模型）、`test/ui-analytics-url.test.tsx`、`test/ui-analytics.test.ts`、`test/ui-drilldown-route.test.tsx`、`test/log-stats-reader.test.ts`（模型作用域汇总/分桶/最慢/overview/previous/usage、`model_options` 与其他作用域）、`test/server-log-analytics.scenarios.ts`（API `model` / 空值 / 非法超长 / usage）。

## 2026-12-31 · 仪表盘与用量页按请求状态筛选统计

`/api/logs/stats` 新增 `status=normal|error` 筛选；仪表盘与用量页筛选栏新增“状态”下拉（全部状态 / 正常 / 错误），统计查询、深链与日志下钻都携带该筛选。

- 共享类型（`src/shared/types.ts`）：`LogStatsSnapshot["range"]` 新增可选 `status?: LogStatusKind`。
- 服务端（`src/server/logger-analytics.ts`、`src/server/api-log-routes.ts`）：
  - `statsScopeFilter` 改为接收 `{ route, scene, profile_id, status }` 作用域对象；`status` 使用 `LOG_STANDALONE_ERROR_SQL` / `NOT ...` 追加条件，覆盖汇总、趋势、分桶、直方图、最慢列表、`search_recovery`、`previous` 与 `overview`（1 分钟 / 5 分钟 / 今日 / 保留累计）。
  - `readOverview` 改为接收作用域对象，`scopeOptions` 统一把作用域传给嵌套的 5 分钟与上一周期查询；`common.range` 回显 `status`。
  - `GET /api/logs/stats` 解析 `status`（仅 `normal` / `error`），非法或空值返回 400 `logs stats status must be normal or error when supplied.`。
- 仪表盘与用量页（`analytics-data.ts`、`analytics-url.ts`、`AnalyticsShared.tsx`、`AnalyticsDashboardPage.tsx`、`UsageAnalyticsPage.tsx`）：
  - `AnalyticsStatusFilter = "all" | LogStatusKind`、`STATUS_FILTER_OPTIONS`、`fetchLogStats` 第 9 参数 `status`、`useLogStats` 选项/缓存键/依赖加入 `status`。
  - 两页筛选栏新增“状态”下拉；偏好写入 `#analytics?status=` / `#usage?status=`（`all` 不写入，非法忽略）；用量页 `matchesSelectedRange` 与表格 key 纳入状态，未加载时提示并禁用导出。
  - 仪表盘作用域提示与“历史范围”标题追加状态；`trendPeriodLogFilter` 保留 `status`。
- 下钻接线（`StudioPageOutlet.tsx`、`useStudioPageModels.ts`）：`LogDrilldownTarget` 新增 `status`，`onLogDrilldown` 写入 `statusFilter`（缺省清除）。
- 测试：`test/log-stats-reader.test.ts`（状态作用域汇总/分桶/最慢/overview/previous/usage 与组合 route）、`test/server-log-analytics.scenarios.ts`（API 状态筛选、usage、非法值 400）、`test/ui-analytics-status-filter.test.tsx`（两页选择器/提示/下钻/导出门控）、`test/ui-analytics-url.test.tsx`、`test/ui-analytics.test.ts`、`test/ui-drilldown-route.test.tsx`。

## 2026-12-31 · 样本概览按 Claude 场景与搜索回退分组

样本概览“分组方式”新增“Claude 场景”与“搜索回退”两个维度，可按场景或搜索回退触发原因聚合调用、失败率与耗时，并下钻日志或导出 CSV。

- 维度与偏好（`src/ui/logs/log-sample-prefs.ts`）：`LogSampleGroupDimension` 扩展为 `identity | model | profile | credential | endpoint | statusCode | outcome | errorSummary | scene | searchRecovery`，`DIMENSIONS` 同步。
- 分组与 CSV（`src/ui/logs/LogSampleGroups.tsx`）：
  - `buildLogSampleGroups` 新增 `scene`（`entry.claude_scene ?? null`）与 `searchRecovery`（仅有效 `web_search_recovery` 记录取 `reason`，与 `matchesWebSearchRecovery(..., "any")` 同口径，畸形/未知记录归 `null`）分组键与字段。
  - `serializeLogSampleGroupsCsv` 对应列头 `claude_scene` / `search_recovery`（原始键，空值为空串）。
  - `LogSampleGroupTarget` 增加 `{ kind: "scene", scene }` 与 `{ kind: "searchRecovery", searchRecovery }`；`sampleGroupView` 提供“Claude 场景”（标签取 `CLAUDE_SCENE_LABELS`，未记录场景不提供下钻）与“搜索回退”（标签取 `webSearchRecoveryReasonLabel`，未记录搜索回退不提供下钻）视图与来源说明。
  - 查找占位符、维度说明与下拉选项补齐两个维度。
- Studio 接线（`src/ui/app/useStudioPageModels.ts`）：`onLogSampleFilter` 增加 `scene` → `setSceneFilter` 与 `searchRecovery` → `setSearchRecoveryFilter` 分支。
- 样式（`src/ui/styles/app/responsive.css`）：≤640px / 粗指针下 `.log-sample-toolbar` 纳入 44px 按钮规则（“导出分组 CSV”“清除检索”触摸高度）。
- 测试：`test/ui-log-sample-open-logs.test.tsx`（两个新维度的分组标签、来源说明、下钻目标、未记录组无按钮、占位符与说明）、`test/ui-log-status.test.ts`（两维度 CSV 列头与原始键）、`test/ui-log-sample-prefs.test.ts`、`test/ui-drilldown-route.test.tsx`（筛选写入与重置）。

## 2026-12-31 · 日志页导出全部诊断 JSON

日志页在“导出全部 CSV”旁新增“导出全部 JSON”：按当前筛选游标分页读取全部匹配记录（上限 2000），以与“导出 JSON”相同的脱敏白名单生成诊断 JSON（`filters` 记录当前筛选）。

- 日志页（`src/ui/logs/LogsPage.tsx`）：`exportAllState` 记录 `format: "csv" | "json"`；`exportAllLogs(format)` 共用 `collectLogPages` 分页与进度/上限/错误处理，完成时 JSON 调用 `downloadLogExport(collection.entries, exportFilters())`、CSV 调用 `downloadLogCsv`；页头新增 `.logs-export-all-json`“导出全部 JSON”按钮，导出进行中两个按钮均禁用且当前按钮显示 `导出中 N...`。
- 测试（`test/ui-log-export.test.tsx`）：新增两页游标导出的 JSON 用例（断言 `downloadLogExport` 收到两页记录与 `search`/`host` 筛选、下载文件名 `.json`、完成通知）；全量已加载时两个按钮均禁用的断言。

## 2026-12-31 · 仪表盘分布面板导出 CSV

仪表盘剩余分布面板补齐“导出 CSV”：来源分布、响应模型、端点分布、状态码分布、凭据分布、档案分布、Claude 场景、结果分布、错误摘要与搜索回退。

- 共享导出（`src/ui/analytics/analytics-data.ts`）：新增 `DistributionCsvRow`、`distributionRow(key, row)`、`distributionCsv(keyHeader, rows)`（`<key>,requests,error_requests,total_tokens,average_duration_ms`）、`downloadDistributionCsv(stem, keyHeader, rows)`（`compactgate-<stem>-YYYY-MM-DD.csv`）；`profileDistributionCsv` / `downloadProfileDistributionCsv`（`profile_id,profile_name` 两列键）；`searchRecoveryCsv` / `downloadSearchRecoveryCsv`（`row_type,key,requests,success_requests,failed_requests,running_requests,searches`，含 `summary`、`reason`、`provider` 行）。
- 仪表盘（`src/ui/analytics/AnalyticsDashboardPage.tsx`）：来源分布按当前维度导出（`platform` 或 `host` 列）；响应模型（`model`，空值沿用“未识别模型”）、端点（`endpoint`）、状态码（`status`）、凭据（`credential`，空值为空串）、Claude 场景（`scene`）、结果分布（`stream_outcome`，空值为空串）、错误摘要（`error_summary`）各新增“导出 CSV”按钮；档案分布复用 `downloadProfileDistributionCsv`；搜索回退面板在存在回退记录时与“查看全部回退日志”并列新增导出按钮。
- 测试：`test/ui-analytics.test.ts`（`distributionCsv` 转义、`profileDistributionCsv`、`searchRecoveryCsv` 分段行）；`test/ui-analytics-breakdowns.test.tsx`（10 个导出按钮与参数，含来源维度切换为 Host 后的行）。

## 2026-12-31 · 样本概览错误摘要分组与筛选链接一致性

样本概览新增“错误摘要”分组维度并可下钻日志；范围文案补齐响应模型；日志页与样本概览互切时筛选查询串不再从地址栏 hash 丢失；样本页头部新增“复制筛选链接”。

- 分组维度（`src/ui/logs/log-sample-prefs.ts`、`src/ui/logs/LogSampleGroups.tsx`）：`LogSampleGroupDimension` 增加 `errorSummary`；`buildLogSampleGroups` 按裁剪后的 `error_summary` 分组（空值归“无错误摘要”），CSV 列头 `error_summary`；`LogSampleGroupTarget` 增加 `{ kind: "errorSummary", errorSummary }`；`sampleGroupView` 增加“错误摘要”标签、来源说明与下钻按钮（无摘要组不提供下钻）；查找占位符、维度说明与下拉选项同步。
- Studio 接线（`src/ui/app/useStudioPageModels.ts`）：`onLogSampleFilter` 增加 `errorSummary` 分支，写入日志 `errorSummaryFilter`（服务端 `NULLIF(TRIM(error_summary),'') = ?` 精确匹配）。
- 样本页（`src/ui/logs/LogSamplesPage.tsx`）：范围文案新增 `响应模型：<值 | 未识别模型>`；页头新增 `.log-samples-copy-filter-link`“复制筛选链接”按钮（`CopyActionButton`，复制当前 `#samples?…` 地址）。
- 地址栏同步（`src/ui/hooks/useLogFeed.ts`、`src/ui/app/useStudioPageModels.ts`）：`useLogFeed` 的 `filterLogs: boolean` 改为 `logView: "logs" | "samples" | null`，切换 logs ↔ samples 时重新把当前筛选写回目标页面 hash；非日志页不写入。
- 测试：`test/ui-log-filter-url.test.tsx`（切换 logs ↔ samples 保留 hash 查询串、非日志页不写入；既有 harness 改用 `logView`）、`test/ui-log-sample-open-logs.test.tsx`（错误摘要分组/下钻/无摘要无按钮、范围响应模型与复制链接）、`test/ui-log-status.test.ts`（错误摘要 CSV）、`test/ui-log-sample-prefs.test.ts`、`test/ui-drilldown-route.test.tsx`（`errorSummary` 目标映射）。

## 2026-12-31 · 健康页服务进程 CPU 与系统负载

`/api/health`（及 SSE 快照、健康 JSON 导出）的 `runtime` 新增 `cpu`：系统 1/5/15 分钟负载、可用 CPU 核数与进程累计 CPU 时间；健康页“服务进程”卡片展示“系统负载”与“进程 CPU 时间”。

- 共享类型（`src/shared/types.ts`）：新增 `HealthProcessCpu { load_average: [number, number, number], cpu_count, user_ms, system_ms }`，`HealthProcessRuntime` 新增 `cpu`。
- 服务端（`src/server/health.ts`）：`processRuntime()` 每次采样读取 `os.loadavg()`、`os.availableParallelism()`（至少 1）与 `process.cpuUsage()`（微秒转毫秒并夹到非负）。
- 健康页（`src/ui/health/HealthRuntimeSection.tsx`）：“服务进程”卡片在系统内存之后新增“系统负载”（`1.50 / 2.25 / 2.50 · 10 核`）与“进程 CPU 时间”（`用户 1.23s · 系统 450ms`，复用 `formatDurationMs`）。
- 测试：扩展 `test/health-storage.test.ts`（`runtime.cpu` 字段范围）与 `test/ui-health-runtime.test.tsx`（系统负载与进程 CPU 时间文案）。

## 2026-12-31 · 总览保留日志累计按通道下钻

总览“保留日志累计”卡片的三个通道计数（Codex 主路由 / Compact 压缩 / Claude 路由）变为可点击按钮，点击清空其他日志筛选并按该通道打开日志页。

- 统计卡（`src/ui/dashboard/DashboardStatsGrid.tsx`）：新增可选 `onOpenRouteLogs?: (route: RouteKind) => void`；提供时三个计数渲染为 `.dashboard-stat-count-button` 按钮（`aria-label="查看 <通道> 日志（保留 N 条）"`、`title="查看 <通道> 日志"`、标签后带 `↗`），日志计数尚未加载时按钮禁用；未提供回调时保持原静态计数。
- 总览与接线（`DashboardPage.tsx`、`StudioPageOutlet.tsx`、`useStudioPageModels.ts`）：新增 `onLogRouteFilter(route)`（清空其他日志筛选并设置通道筛选）与 `openRouteLogs`（应用筛选后跳转日志页），经 `DashboardPage` 传入统计卡。
- 样式（`dashboard.css`）：`.dashboard-stat-count-button` 按钮重置、悬停强调色与键盘焦点轮廓。
- 测试：`test/ui-drilldown-route.test.tsx`（`onLogRouteFilter` 写入与重置、统计卡按钮点击回调与 aria）、`test/ui-readiness.test.tsx`（仅提供回调时渲染按钮、aria 与禁用态）。

## 2026-12-31 · 日志页导出全部筛选 CSV

日志页新增“导出全部 CSV”：当服务端还有更多匹配记录时，按当前筛选通过游标分页读取全部匹配日志（最多 2000 条）并下载脱敏 CSV，完成后在页面提示导出条数。

- 分页收集（`src/ui/logs/log-export.ts`）：新增 `LOG_EXPORT_ALL_MAX_ROWS`（2000）、`LOG_EXPORT_ALL_PAGE_SIZE`（200）与 `collectLogPages(fetchPage, options)`，沿既有 `next_before_sequence` 游标倒序读取直到 `has_more=false` 或达到上限；游标不前进、空页或异常时提前停止并标记 `truncated`；支持 `onProgress` 回调。
- 日志页（`src/ui/logs/LogsPage.tsx`）：
  - 新增 `exportAllQuery()`（与 `/api/logs/recent` 同一筛选词汇，含全部高级筛选、下钻与 `limit=200`）与 `exportAllLogsCsv()`：调用 `collectLogPages` 拉取全部匹配页后下载 CSV（复用 `downloadLogCsv` 白名单）。
  - 页头新增 `.logs-export-all-csv`“导出全部 CSV”按钮：进行中禁用并显示 `导出中 N...`；`hasMoreLogs=false` 时禁用并提示“当前筛选结果已全部加载，可直接导出”。
  - 导出完成/失败在工具栏上方显示 `.logs-export-notice`：成功为 `role="status"`“已导出全部 N 条”（达到上限时附“服务端共匹配 M 条”），失败为 `role="alert"`“导出全部失败：…”；均带“关闭”按钮。
- 样式（`logs.css`、`responsive.css`）：`.logs-export-notice` 通知条与错误配色；≤640px/粗指针下通知内按钮最小高度 44px。
- 测试（`test/ui-log-export.test.tsx`）：`collectLogPages` 游标翻页/进度/上限/不前进游标；日志页点击导出全部触发两页请求（校验筛选与 `before_sequence`）、下载 CSV 与状态通知；全部已加载时禁用；503 错误显示 `role="alert"`。

## 2026-12-31 · 路由页压缩能力探测

路由页“Codex 压缩协议详情”新增“压缩能力探测”面板，把既有 `POST /api/compact/capability-probe` 接入 Studio：填写请求模型后显式点击，向上游发送一次有界真实压缩请求并展示结果。

- 共享类型（`src/shared/types.ts`）：新增 `CompactCapabilityProbeUsage`（`inputTokens` / `outputTokens` / `totalTokens`）与 `CompactCapabilityProbeResult`；`src/server/compact-capability-probe.ts` 改为从共享类型导入并重新导出，接口与响应不变。
- 探测面板（`src/ui/routes/CompactCapabilityProbePanel.tsx`）：可编辑“请求模型”输入（默认取当前主模型覆盖，留空发送 `{}` 由服务端使用已配置覆盖），显式点击“探测压缩能力”才请求；显示“支持原生压缩 / 不支持原生压缩”徽标、失败原因、协议、上游状态、终止事件、压缩项数、Token 用量（输入/输出/总计），请求错误以 `role="alert"` 提示。说明文案明确最多 30 秒 / 512 KiB、可能消耗少量上游 Token 且不写入请求日志。
- 路由页（`src/ui/routes/RoutesPage.tsx`）：在“Codex 压缩协议详情”折叠区内、`CodexProtocolStatus` 之后渲染探测面板。
- 样式（`routes.css`、`responsive.css`）：探测面板标题/输入/结果卡/徽标/指标网格样式；≤760px 下标题纵向排列、按钮与输入最小高度 44px、指标单列。
- 测试（`test/ui-compact-capability-probe.test.tsx`）：带模型请求体与支持结果渲染、空模型发送 `{}` 与不支持详情、编辑模型后重试与 400 错误提示。

## 2026-12-31 · 样本概览按模型、档案与凭据分组

样本概览“分组方式”新增“模型”“档案”“凭据”三个独立维度，可跨上游聚合查看调用、失败率与耗时，并按所选维度下钻日志或导出 CSV。

- 维度与偏好（`src/ui/logs/log-sample-prefs.ts`）：`LogSampleGroupDimension` 扩展为 `identity | model | profile | credential | endpoint | statusCode | outcome`，`DIMENSIONS` 同步，本地偏好可直接持久化新维度。
- 分组与 CSV（`src/ui/logs/LogSampleGroups.tsx`）：
  - `buildLogSampleGroups` 新增 `model`（键为 `target_model ?? source_model`）、`profile`（`profile_id`，保留 `profile_name`）、`credential`（`key_name`）分组键与字段。
  - `serializeLogSampleGroupsCsv`：模型/凭据维度列头为 `model` / `credential`；档案维度为 `profile_id,profile_name` 两列，其余指标列不变；文件名后缀沿用 `-model` / `-profile` / `-credential`。
  - `LogSampleGroupTarget` 改为带 `kind` 判别字段的联合类型（identity / model / profile / credential / endpoint / statusCode / outcome）；模型视图按“目标模型优先”聚合，未知模型不提供下钻（与端点空值一致），档案与凭据含未记录/未标注组并可精确下钻。
  - 查找框占位符与维度说明补齐三个新维度；分组方式下拉新增“模型 / 档案 / 凭据”选项。
- Studio 接线（`src/ui/app/useStudioPageModels.ts`）：`onLogSampleFilter` 改为按 `kind` 分派：模型写入日志搜索（`q`），档案写入 `profile_id`（含空值），凭据写入 `key_name`（含空值）。
- 测试：`test/ui-log-sample-open-logs.test.tsx`（新维度选项、分组标签、下钻目标与未知模型无按钮）、`test/ui-drilldown-route.test.tsx`（模型/档案/凭据筛选写入与清理）、`test/ui-log-status.test.ts`（三个新维度 CSV 列头与行）、`test/ui-log-sample-prefs.test.ts`（新维度偏好往返）。

## 2026-12-30 · 命令面板：错误日志入口与按请求 ID 打开

命令面板新增“查看错误日志”操作；输入请求 UUID 或含 `open=<uuid>` 的日志链接时，追加并优先显示“打开请求 <uuid>”，执行后在日志页按该 ID 展开请求详情。

- 命令构造（`src/ui/shared/studio-commands.ts`）：
  - `buildStudioCommands` 新增可选 `onOpenErrorLogs`，生成操作命令 `open-error-logs`（“查看错误日志”，hint “仅筛选错误”，执行后关闭面板）。
  - 新增 `buildOpenRequestCommand(query, onOpen)`：仅当查询为请求 UUID（不区分大小写，统一转小写）或包含 `open=<uuid>`（如分享的 `#logs?…&open=…` 链接）时返回 `open-request-id` 命令（label `打开请求 <uuid>`，group “搜索”）；否则返回 `null`。
- Studio 接线（`src/ui/app/StudioApp.tsx`）：“查看错误日志”调用 `onLogErrorFilter` 并导航到日志页；面板 `extraCommands` 先列出已保存视图，再依次追加打开请求与日志搜索命令，使 UUID 查询下默认首项为“打开请求”；打开请求先 `navigateTo("logs")` 再 `onLogOpen(requestId)`，写入 `#logs?open=<uuid>` 并复用日志页按 ID 读取/展开逻辑。
- 测试（`test/ui-command-palette.test.tsx`）：命令列表含“查看错误日志”且执行调用回调并关闭；`buildOpenRequestCommand` 对空串、普通词、畸形 ID 与非法链接返回 `null`，对大小写 UUID 与分享链接提取并归一化；面板中 UUID 查询首项为“打开请求”且 Enter 只触发打开。

## 2026-12-30 · 健康页服务进程内存占用

`/api/health` 与 SSE 快照的 `runtime` 新增进程与系统内存字段，健康页“服务进程”卡片展示常驻内存、堆内存与系统内存占用。

- 共享类型（`src/shared/types.ts`）：新增 `HealthProcessMemory { rss_bytes, heap_used_bytes, heap_total_bytes, system_total_bytes, system_free_bytes }`，`HealthProcessRuntime` 新增 `memory`。
- 服务端（`src/server/health.ts`）：`processRuntime()` 每次采样读取 `process.memoryUsage()` 与 `os.totalmem()/os.freemem()`，输出 `runtime.memory`；`/api/health`、SSE 快照与健康 JSON 导出均包含该字段。
- 健康页（`src/ui/health/HealthRuntimeSection.tsx`）：“服务进程”卡片在运行时长后新增“常驻内存 (RSS)”（`formatByteSize`）、“堆内存”（`StorageUsageMeter`，已用/预留）与“系统内存”（`StorageUsageMeter`，已用/总量）三行。
- 测试：扩展 `test/health-storage.test.ts`（`/api/health` 的 `runtime.memory` 数值范围）与 `test/ui-health-runtime.test.tsx`（服务进程卡片内存文案、百分比与进度条 aria）。

## 2026-12-30 · 总览实时脉搏按分钟下钻日志

总览“实时脉搏”的 30 根分钟柱中，有请求的柱体现在可点击，按该分钟 `[from, to)` 范围打开日志页；无请求柱保持静态。

- 脉搏图（`src/ui/dashboard/DashboardPulse.tsx`）：新增可选 `onOpenLogs?: (filter: LogDrilldownFilter) => void`；提供时容器 `role` 由 `img` 变为 `group`（保留汇总 aria-label），有请求的柱体渲染为 `.pulse-bar.has-requests.is-clickable` 按钮，`aria-label="查看 <刚刚/ N 分钟前>（X 请求，Y 错误）的日志"`，`title` 追加“点击查看该分钟日志”，点击传入 `{ from, to }`（该分钟起止 ISO 时间）；无请求柱与未提供回调时保持原静态 `<span>` 与 `role="img"`。
- 总览接线（`DashboardPage.tsx`、`StudioPageOutlet.tsx`）：`DashboardPage` 新增可选 `onOpenLogs` 并传给 `DashboardPulse`，Studio 传入 `openLogs`。
- 样式（`dashboard.css`）：`.pulse-bar.is-clickable` 重置按钮边框/背景/内边距，悬停提亮填充，键盘焦点可见轮廓。
- 测试：新增 `test/ui-dashboard-pulse-drilldown.test.tsx`（按钮数量、aria/title、点击分钟范围）；扩展 `test/ui-decision-timeline.test.tsx`（无回调时保持 `role="img"` 与静态柱体）。

## 2026-12-30 · 健康页调度事件导出 CSV

健康页“最近调度事件”区块新增“导出 CSV”，按页面顺序导出事件的结构化字段，空列表时禁用。

- 导出 helper（`src/ui/health/scheduling-format.ts`）：新增 `SCHEDULING_EVENTS_CSV_HEADER`（13 列：`time`、`scope`、`kind`、`profile_id`、`profile_name`、`target_id`、`target_label`、`reset_scope`、`health_reset`、`stickiness_cleared`、`from_state`、`to_state`、`reason`）、`schedulingEventsCsv(events)`（复用共享 `csvDocument`，UTF-8 BOM；`health_reset` 布尔转 `true`/`false`，空值输出空字段）、`schedulingEventsCsvFilename`（`compactgate-scheduling-events-YYYY-MM-DD.csv`）与 `downloadSchedulingEventsCsv`。
- 区块（`HealthSchedulingEventsSection.tsx`）：标题右侧计数与 `.health-scheduling-events-export`“导出 CSV”按钮放入 `.health-scheduling-events-actions`；按钮在无事件时禁用，点击导出当前事件列表。
- 样式（`health.css`）：新增区块操作区布局；≤640px/粗指针下导出按钮最小高度 44px。
- 测试：扩展 `test/ui-health-scheduling-events.test.tsx`（空态禁用、有事件时启用、CSV 表头/行内容/BOM 与文件名）。

## 2026-12-30 · 已保存日志视图重命名

日志页的已保存筛选视图支持原地重命名：保留原视图 ID、筛选条件与活动/已修改状态，名称冲突或为空时拒绝并提示。

- 工具栏（`src/ui/logs/LogSavedViews.tsx`）：每个已存视图新增 `.logs-saved-view-rename` 按钮（`aria-label="重命名视图 <名称>"`，显示 `✎`）；点击后视图替换为 `.logs-saved-view-rename-form` 内联表单（输入框 `aria-label="重命名视图 <名称>"`、保存 / 取消），Enter 提交、Esc 取消；提交去除首尾空白并限制 `LOG_VIEW_NAME_MAX`，空名称提示“视图名称不能为空。”，与其他视图同名提示“已存在同名视图。”；成功后写回 localStorage 并保持 `activeViewId`。
- 样式（`src/ui/styles/app/logs.css`）：`.logs-saved-view-rename` 与更新/删除按钮一致的 32px 高度与分隔线，`pointer: coarse` 下最小高度 44px。
- 测试：扩展 `test/ui-log-saved-view-state.test.tsx`（重名拒绝且不落盘、原地重命名保留 ID、视图文本更新、Esc 取消）。

## 2026-12-30 · 样本概览最近结果可打开具体请求

样本概览每组“最近 N 次”结果条现在可逐个点击，直接打开对应请求的日志详情，便于从失败分布定位到具体请求。

- 分组模型（`src/ui/logs/LogSampleGroups.tsx`）：新增 `LogSampleRecentResult`（`request_id`、`success`、`time`、`status`、`duration_ms`），`LogSampleGroup.recent` 由布尔数组改为结果对象数组（仍保留最新 10 条，CSV `recent_pattern` 输出不变）；组件新增可选 `onOpenRequest(requestId)`。
- 交互：提供 `onOpenRequest` 时，最近结果条渲染为 `.log-recent-pattern.is-interactive` 按钮组（`role="group"` 保留汇总 aria-label），每个 `.log-recent-open` 按钮带 `aria-label` / `title`（请求 ID、成功/失败、时间、状态码、耗时），点击打开该请求；未提供回调时保持原静态 `role="img"` 渲染。
- 页面接线（`LogSamplesPage.tsx`、`StudioPageOutlet.tsx`）：新增 `onOpenRequestInLogs` 并传入 `LogSampleGroups`，由 Studio 的 `openLogRequest` 跳转日志页并展开对应请求。
- 样式（`logs.css`）：`.log-recent-open` 透明按钮包裹原结果条，桌面 11×22，≤760px/粗指针 13×44；保留焦点可见轮廓。
- 测试：扩展 `test/ui-log-status.test.ts`（最近结果对象与请求 ID 顺序）、`test/ui-log-sample-open-logs.test.tsx`（按钮组 aria、每个结果 aria-label 与点击回调）。

## 2026-12-30 · 路由试算结果复制

路由试算结果区新增“复制试算结果”，把本次试算的路由判定字段按白名单序列化为 JSON，便于在排查或讨论分流时粘贴。

- 摘要模块（`src/ui/config/route-preview-summary.ts`）：新增 `RoutePreviewSummary`、`buildRoutePreviewSummary(preview, now)` 与 `serializeRoutePreviewSummary`；显式挑选请求方法/路径、路由、压缩模式、判定来源、上游 origin 与 pathname（从 `upstream_url` 解析后只保留 `origin` / `pathname`，不复制原始 URL）、上游协议、协议转换方式、源/目标模型、改写标记、`used_draft`、档案/密钥选择与原因、Claude 场景及文本字节数。
- 试算面板（`ConfigPreviewPanel.tsx`）：有试算结果时在结果区顶部渲染 `.config-preview-result-actions` 与 `CopyActionButton`“复制试算结果 / 已复制”（`aria-label="复制试算结果"`）。
- 样式（`config.css`、`responsive.css`）：结果操作区跨两列右对齐；≤640px/粗指针下按钮最小高度 44px。
- 测试：扩展 `test/ui-route-preview.test.ts`（按钮渲染、完整摘要字段、`upstream_url` 内嵌凭据/查询参数不进入复制内容）。

## 2026-12-30 · 手动创建配置版本备份

“备份与迁移”页的版本备份区新增“立即备份”，可随时把当前已保存配置复制为一份新备份，与自动备份共享同一命名规则、0600 权限与最近 3 份轮换。

- 服务端：`config-file-repository.ts` 新增 `createConfigBackup(configPath)`，通过既有 `backupCurrentConfig` 写入备份、按 `MAX_CONFIG_BACKUPS` 轮换后返回 `{ id, created_at, size_bytes }`，配置文件缺失时抛出 404 `Config file was not found.`；`ConfigStore.createBackup()` 在写队列内调用；新增 `POST /api/config/backups` 返回 `{ backup }`，不修改配置或 revision。
- 配置页（`ConfigBackupsPanel.tsx`）：页头操作区新增 `.config-backup-create`“立即备份 / 备份中...”按钮，成功后刷新列表并提示“已创建备份（时间）。”；创建、刷新、确认中禁用列表操作；说明文案更新为“服务端版本备份”，空态提示包含手动备份。
- 样式（`config.css`）：新增 `.config-backups-head-actions` 间距与换行；≤600px 下两个头部按钮等宽伸展且最小高度 44px。
- 测试：扩展 `test/server-config-backups.scenarios.ts`（POST 创建、下载内容、连续创建后保留 3 份并淘汰最早）、`test/config-backup-retention.test.ts`（`store.createBackup` 轮换）与 `test/ui-config-backups.test.tsx`（点击创建、POST 请求、刷新列表与提示）。

## 2026-12-30 · 仪表盘趋势 CSV 导出

仪表盘页头新增“导出趋势 CSV”，把当前统计范围的趋势桶导出为 CSV，包含请求、Token、平均与 P50/P95 耗时、首响应、首响应后与生成速度。

- CSV 序列化（`src/ui/analytics/analytics-data.ts`）：新增 `trendCsv(points)` 与 `downloadTrendCsv(points)`，使用共享 `csvDocument` 输出 UTF-8 BOM，列为 `period`、请求（总/正常/错误）、Token 构成（输入/输出/缓存读取/缓存创建/推理/总 Token）、平均耗时/首响应/首响应后/生成速度，以及耗时/首响应/首响应后/生成速度的 P50/P95；空值输出为空字段；下载文件名 `compactgate-dashboard-trend-YYYY-MM-DD.csv`。
- 页面（`AnalyticsDashboardPage.tsx`）：页头操作区在“刷新”前新增 `.analytics-trend-export`“导出趋势 CSV”按钮，无统计快照或无趋势桶时禁用。
- 测试：扩展 `test/ui-analytics.test.ts`（列头、空值、行数与 BOM）与 `test/ui-analytics-trend-drilldown.test.tsx`（按钮文本、点击导出当前趋势点、无快照时禁用）。

## 2026-12-30 · 用量页按时段下钻日志

用量页“Token 趋势”与“时段明细”现在可以按选中小时或本地日历日直接下钻日志，并保留当前统计范围的通道、场景与档案筛选。

- 下钻筛选 helper（`src/ui/analytics/analytics-data.ts`）：新增 `TrendPeriodLogFilter` 与 `trendPeriodLogFilter(point, granularity, scope)`，复用 `trendBucketRange` 生成时段范围并保留 `route` / `scene` / `profile_id`（含未记录档案 `null`），不把统计范围的 `calendar_tz` 带入小时下钻；仪表盘趋势图改用同一 helper。
- Token 趋势（`AnalyticsShared.tsx`、`UsageAnalyticsPage.tsx`）：`AnalyticsTokenBreakdownChart` 新增可选 `onOpenPeriodLogs`，传入时在读数下方渲染 `.analytics-trend-open`“查看该时段日志”按钮；用量页传入与时段明细共用的下钻处理函数。
- 时段明细（`UsageAnalyticsPage.tsx`）：每个时段的标签改为 `.analytics-drilldown` 按钮（`aria-label="查看 <时段> 的请求日志"`，显示 `↗`），点击按该小时或本地日历日下钻；面板说明追加“点击时段查看日志”。
- 测试：扩展 `test/ui-analytics.test.ts`（`trendPeriodLogFilter` 与 Token 趋势按钮）；新增 `test/ui-usage-period-drilldown.test.tsx`（小时下钻不带旧时区并保留通道/场景/档案、按天本地日范围与未记录档案、Token 趋势与时段明细两条入口）。

## 2026-12-30 · 仪表盘趋势图按时段下钻日志

仪表盘“请求趋势”“Token 趋势”“响应耗时趋势”“生成速度趋势”四张图在读数列下方新增“查看该时段日志”，按当前选中的小时或本地日历日打开日志页，并保留统计范围的通道、场景与档案筛选。

- 时段范围（`src/ui/analytics/analytics-data.ts`）：将 `sceneTrendBucketRange` 改名为通用的 `trendBucketRange`（输入只需 `{ key }`），小时键转为 `[start, start+1h)` 且不带 `calendar_tz`，本地日历日键转为 `dateInputsToRange` 的日范围与时区；场景趋势与四张主趋势图共用。
- 图表与页面（`AnalyticsShared.tsx`、`AnalyticsDashboardPage.tsx`）：`AnalyticsTrendChart` 新增可选 `onOpenPeriodLogs`，传入时渲染 `.analytics-trend-open`“查看该时段日志”按钮（`aria-label="查看 <时段> 的请求日志"`）；仪表盘为四张趋势图传入同一处理函数，按 `stats.data.range` 的 `route` / `scene` / `profile_id`（含未记录档案 `null`）组装下钻筛选，不把统计范围的 `calendar_tz` 带入小时下钻。
- 样式（`dashboard.css`、`responsive.css`）：`.analytics-trend-open` 与场景趋势按钮共用顶部间距；窄屏/粗指针下两者最小高度 44px。
- 测试：扩展 `test/ui-analytics.test.ts`（按钮仅在提供回调时渲染与 aria-label、`trendBucketRange`）；新增 `test/ui-analytics-trend-drilldown.test.tsx`（四张趋势图下钻、小时不带旧时区、保留通道/场景/档案、按天使用本地日范围与未记录档案筛选）。

## 2026-12-30 · 样本概览偏好持久化

样本概览的“分组方式”与排序选择现在保存在浏览器本地，刷新或再次进入页面后保持；非默认分组的 CSV 文件名带上维度后缀。

- 偏好模块（`src/ui/logs/log-sample-prefs.ts`）：localStorage 键 `compactgate-log-sample-prefs`，`readLogSamplePreferences` 逐字段校验 dimension/order 并对无效或损坏 JSON 回退默认（identity / calls）；`writeLogSamplePreferences` 存储失败返回 false；`LogSampleGroupDimension` 类型移至该模块并由 `LogSampleGroups.tsx` 重新导出，避免模块循环依赖。
- 页面（`LogSampleGroups.tsx`）：初始化与变更时读写偏好；`logSampleCsvFilename(now, dimension)` 对非默认维度生成 `compactgate-log-samples-<dimension>-<时间>.csv`，默认维度文件名不变。
- 测试：新增 `test/ui-log-sample-prefs.test.ts`（默认值、回环、无效字段回退、写入失败）；扩展 `test/ui-log-sample-open-logs.test.tsx`（卸载重挂后保持分组方式与排序）。

## 2026-12-30 · 日志视图导出与导入

日志页“已保存的筛选视图”支持导出为 JSON 文件与从文件导入，便于在不同浏览器或机器间迁移调查视图。

- 视图文件格式（`log-views.ts`）：`serializeLogViews` 输出 `{ version: 1, exported_at, views }`；`parseLogViewsImport` 接受版本化文档或裸数组，复用 `parseLogViews` 校验并返回忽略数量，非法 JSON/缺视图列表给出中文错误；`mergeImportedLogViews` 按名称合并（同名覆盖筛选、保留原 ID，新视图追加并规避 ID 冲突，最多保留 20 个）。
- 工具栏（`LogSavedViews.tsx`）：新增 `.logs-saved-view-export`“导出视图”（无视图时禁用）与 `.logs-saved-view-import`“导入视图”（隐藏 file input），导出下载 `compactgate-log-views-<时间>.json` 并提示数量；导入后显示新增/覆盖/忽略数量或错误，失败以 `role="alert"` 呈现。
- 样式（`logs.css`）：新增 `.logs-saved-view-feedback.is-ok/.is-error`。
- 测试：新增 `test/ui-log-view-transfer.test.ts`（导出/导入/合并/错误）；扩展 `test/ui-log-saved-view-state.test.tsx`（导出下载、导入合并、错误提示）。

## 2026-12-30 · 下载配置版本备份

“备份与迁移”页的每份版本备份新增“下载”，可将该备份的完整 JSON 保存到本地；备份可能包含直填 API key，页面在成功提示中再次提醒按凭据文件保管。

- 服务端：`ConfigStore.downloadBackup(backupId)` 在写队列内读取备份（损坏 JSON 返回 `Config backup must contain valid JSON.`，非法/未知 ID 返回 400）；新增 `GET /api/config/backups/download?backup_id=...`，响应带 `cache-control: no-store` 与 `content-disposition: attachment; filename="<backup_id>"`。
- 配置页（`ConfigBackupsPanel.tsx`）：备份操作区新增 `.config-backup-download`“下载 / 下载中...”按钮，调用接口后以 `compactgate-config-backup-<created_at>.json` 下载并显示凭据提醒；下载期间禁用对比/恢复/删除/刷新按钮；窄屏操作按钮统一 44px。
- 测试：扩展 `test/server-config-backups.scenarios.ts`（下载内容、响应头、缺失 ID 400）与 `test/ui-config-backups.test.tsx`（请求、Blob 下载文件名与提示）。

## 2026-12-30 · 健康页服务进程信息

健康快照与健康页新增服务进程运行信息：PID、Node.js 版本、启动时间与运行时长。

- 共享类型与服务端：`src/shared/types.ts` 新增 `HealthProcessRuntime` 与 `HealthResponse.runtime`；`healthForConfig` 返回 `pid`、`node_version`、`started_at`、`uptime_ms`（启动时间按进程 uptime 计算并保持稳定），`/api/health` 与 SSE `snapshot.health` 同步携带。
- 健康页：`HealthRuntimeSection` 在“存储与客户端”网格新增“服务进程”卡片（PID 徽标、Node.js 版本、启动时间、`formatUptime` 运行时长）；`.health-runtime-grid` 改为 `repeat(auto-fit, minmax(240px, 1fr))` 自适应列，窄屏仍单列。
- 测试：扩展 `test/health-storage.test.ts`（API 返回 runtime 字段）与 `test/ui-health-runtime.test.tsx`（服务进程卡片与运行时长格式）。

## 2026-12-30 · 健康页自动刷新暂停

健康页每 4 秒自动刷新现在可以暂停与恢复，便于在巡检时固定当前采样；手动“刷新状态”仍可随时使用。

- 刷新 hook（`src/ui/hooks/useHealthRefresh.ts`）：新增 `autoRefreshPaused` 与 `toggleAutoRefresh`；暂停时停止轮询定时器并跳过已排队回调，手动 `refreshHealth` 不受影响；恢复时立即刷新一次并重新开始 4 秒轮询；暂停不中止在途的手动刷新请求，禁用/卸载时仍会中止并清空请求。
- 健康页（`src/ui/health/HealthPage.tsx`、`HealthHeroSection.tsx`、`useStudioPageModels.ts`）：头部操作区新增“暂停自动刷新 / 恢复自动刷新”按钮（`aria-pressed`，暂停高亮 `.health-auto-refresh.is-paused`）；Hero 状态在暂停时显示“已暂停自动刷新”而不是“自动轮询”；未传入回调的调用方不渲染按钮。
- 样式（`src/ui/styles/app/health.css`）：新增 `.health-auto-refresh.is-paused` 琥珀色状态样式；窄屏沿用现有全宽 44px 操作按钮。
- 测试：新增 `test/ui-health-auto-refresh.test.tsx`（暂停停止轮询、手动刷新可用、恢复立即刷新并继续轮询、按钮状态与 Hero 文案）。

## 2026-12-30 · 样本概览按端点、状态码与结果分类分组

样本概览的“分组明细”新增“分组方式”选择，除默认的上游/凭据/通道/模型/档案外，可按端点、状态码或结果分类重新聚合已加载记录。

- 分组模型（`src/ui/logs/LogSampleGroups.tsx`）：`buildLogSampleGroups(logs, dimension)` 支持 `identity` / `endpoint` / `statusCode` / `outcome`；非默认维度保留调用数、失败数、成功率、耗时与首响应/生成速度画像及最近结果条，`LogSampleGroup` 显式携带维度字段；`serializeLogSampleGroupsCsv` 按维度输出列头（`endpoint` / `status_code` / `stream_outcome`），默认维度保持原 `LOG_SAMPLE_CSV_HEADER`。
- 页面交互：`LogSampleGroups` 工具栏在排序后新增 `.log-sample-dimension`“分组方式”选择；查找占位符与底部说明随维度更新；每组显示维度标签与“按端点/状态码/结果分类聚合”。
- 下钻：`LogSampleGroupTarget` 扩展为联合类型，端点/状态码/结果分组分别传递 `{ endpoint }` / `{ statusCode }` / `{ outcome }`；`useStudioPageModels.onLogSampleFilter` 清空其他筛选后写入对应精确筛选；默认分组仍传递 `{ host, model, route, profile_id }`。
- 测试：扩展 `test/ui-log-sample-open-logs.test.tsx`（分组方式切换、标签与下钻目标）、`test/ui-log-status.test.ts`（非默认维度 CSV）、`test/ui-drilldown-route.test.tsx`（新目标写入筛选并清空旧条件）。

## 2026-12-30 · 命令面板应用日志视图

命令面板现在列出浏览器本地保存的日志筛选视图，可按名称或筛选摘要搜索并直接应用。

- 日志筛选应用：`useLogFeed` 新增 `applyLogView(filters)` 统一写入全部筛选状态；`useStudioPageModels` 以 `onApplyLogView` 传给 `LogsPage`，`LogsPage.applySavedView` 优先复用该入口。
- 命令面板：`buildSavedLogViewCommands(views, onApply, query)` 生成“日志视图：名称”命令（分组“日志视图”，hint 为筛选摘要，按名称/摘要多词匹配）；`StudioApp` 从 localStorage 读取视图，执行时应用筛选并跳转日志页。
- 状态同步：`LogSavedViews` 在外部筛选（如命令面板）匹配某视图时同步最近活动视图，之后继续修改筛选会显示该视图的“更新”按钮。
- 测试：扩展 `test/ui-command-palette.test.tsx`（视图命令构建、摘要匹配、执行）与 `test/ui-log-saved-view-state.test.tsx`（外部应用后继续修改显示更新按钮）。

## 2026-12-30 · 配置档案两两对比

在配置档案卡片上增加“对比基准”选择，可把任意档案与其他档案（或当前运行时配置）做只读有效配置对比。

- 服务端：`ConfigProfileDiff` 新增 `base_profile_id` / `base_profile_name`；`ConfigStore.diffProfile(scope, profileId, baseProfileId?)` 支持以另一档案应用后的有效配置为基准，分别经 `applyConfigProfile`、`validateConfig` 与 OAuth 绑定校验后生成公开视图并由 `diffPublicConfigs` 输出脱敏差异（含当前档案切换）；`GET /api/config/profiles/diff` 新增可选 `base_profile_id`，空值 400、未知基准 404，仍只读不应用、不落盘、不含密钥值。
- 配置页：`ProfileScopeCard` 在档案数大于 1 时显示“对比基准”选择（默认“当前运行时配置”，可选其他档案）；已展开的对比在切换基准时自动重新加载，基准档案被删除时回退到当前运行时配置。`ConfigDiffView` 支持可选 `heading` / `beforeLabel`，档案对比按基准显示“与档案「X」的差异”与“基准档案 / 档案”标签；空差异提示两份档案有效配置一致。
- 样式：`config.css` 新增 `.profile-diff-base*`，`responsive.css` 在 760px 以下让基准选择占满行并保证 44px 触控高度。
- 测试：扩展 `test/config-profile-diff.test.ts`（两两对比、自对比空差异、未知基准/空基准、无密钥与只读）与 `test/ui-config-profile-diff.test.tsx`（基准选择、请求参数、标题/标签、切换基准自动刷新）。

## 2026-12-30 · 日志实时暂停增强

为暂停实时日志补充状态提示条、键盘快捷键与命令面板入口，暂停状态更易发现与恢复。

- 暂停提示条：`LogLivePausedNotice`（`src/ui/logs/LogLivePauseButton.tsx`）在日志页与样本概览顶部显示“实时更新已暂停…期间新增 N 条请求”并提供“恢复并刷新”；`logs.css` 新增 `.logs-live-paused-notice`，窄屏按钮 44px。
- 快捷键：共享 `useLogLivePauseShortcut` 在日志页与样本概览支持按 `P` 暂停/恢复（忽略输入控件与模态框）；`LogLivePauseButton` 添加 `aria-keyshortcuts="P"`，日志页键盘提示与 `KeyboardHelpDialog` 同步说明。
- 命令面板：`buildStudioCommands` 新增 `toggle-live-logs`（按状态显示“暂停实时日志 / 恢复实时日志”与待处理计数），`StudioApp` 接入 `logsPage` 状态与回调。
- 测试：扩展 `test/ui-log-live-pause.test.tsx`（提示条、P 快捷键、提示条恢复）、`test/ui-log-keyboard.test.tsx`（P 忽略输入框）、`test/ui-keyboard-help.test.tsx` 与 `test/ui-command-palette.test.tsx`（命令与待处理提示）。

## 2026-12-30 · 日志实时暂停

日志页与样本概览新增“暂停实时”开关：暂停期间保持当前已加载列表不变，只累计新的插入事件，恢复后刷新首屏。

- 日志源（`src/ui/hooks/useLogFeed.ts`）：新增 `livePaused`、`pausedLiveCount` 与 `toggleLivePaused`；暂停时跳过 `snapshot` 日志页合并、`log` 插入事件（`operation` 为 `insert` 时计数，更新不计数）及定时/恢复刷新，配置与健康快照和 `codex_status` 仍正常应用；SSE 断线恢复仍更新连接状态；恢复时清零计数并递增 `reloadToken` 按当前筛选重新加载首屏。
- 页面（`src/ui/logs/LogLivePauseButton.tsx`、`LogsPage.tsx`、`LogSamplesPage.tsx`、`useStudioPageModels.ts`）：共享按钮（`aria-pressed`，暂停时高亮 `.is-paused`，有待处理插入显示“恢复实时 · N 条”），接入日志页与样本概览头部操作区。
- 样式（`src/ui/styles/app/logs.css`）：新增 `.logs-live-toggle.is-paused` 警示色样式。
- 测试：新增 `test/ui-log-live-pause.test.tsx`（实时插入合并、暂停计数与快照隔离、恢复重载）。

## 2026-12-30 · 配置档案对比当前运行时

在配置页档案卡片上增加“对比”，应用档案前可查看它与当前已保存运行时配置的公开字段差异。

- 服务端：新增 `ConfigProfileDiff` 类型、`ConfigStore.diffProfile(scope, profileId)` 与 `GET /api/config/profiles/diff?scope=...&profile_id=...`；在写队列内用 `applyConfigProfile` 生成应用该档案后的候选配置，经 `validateConfig` 与 OAuth 绑定校验后，以 `buildPublicConfig` + `diffPublicConfigs` 返回当前与候选的脱敏差异（含当前档案切换，最多 200 项）；只读不应用、不落盘、不返回密钥值；缺 profile_id / 非法 scope 400、未知档案 404。
- 档案卡片：`ProfileScopeCard` 每项操作区新增“对比 / 收起对比 / 对比中...”按钮（`aria-expanded`），行内 `.profile-item-diff` 复用 `ConfigDiffView` 显示“当前 / 档案”值与“应用后使用档案值”；config.revision 变化时关闭并作废旧请求，失败显示错误与重试。
- 样式：`config.css` 调整档案操作区为三列（含 ≥640px 容器查询），`.profile-item-diff` 跨整行；`responsive.css` 窄屏操作区三等分列。
- 测试：新增 `test/config-profile-diff.test.ts`（差异内容、无密钥泄露、只读、应用后一致、参数错误/404）与 `test/ui-config-profile-diff.test.tsx`（按需加载、错误重试、收起）。

## 2026-12-30 · 日志已存视图状态与一键更新

让已保存的日志筛选视图显示当前匹配/已修改状态，并支持直接更新。

- 匹配与规范化：`log-views.ts` 新增 `logViewQuery` / `logViewMatchesFilters`，用与 URL 相同的规范化查询比较视图与当前筛选。
- 状态与更新：`LogSavedViews` 记录最近应用的视图；当前筛选与视图匹配时高亮 `.is-active`（`aria-pressed`），应用后继续修改筛选时该视图显示 `.is-modified` 与“更新”按钮（`aria-label="用当前筛选更新视图 X"`），点击原地覆盖筛选；同名保存保留原视图 ID，删除活动视图清空状态。
- 样式：`logs.css` 增加 `.logs-saved-view.is-active`、`.is-modified`、`.logs-saved-view-update` 与触控 44px 高度。
- 测试：新增 `test/ui-log-saved-view-state.test.tsx`（应用高亮、修改后更新、同名保存保留 ID）。

## 2026-12-30 · 配置页服务监听地址编辑

在配置页“连接与路由”页签补上 `listen` 监听地址编辑，并明确“下次启动生效”边界。

- 表单状态：`ConfigFormState` 新增 `listen`（`emptyForm` 默认 `127.0.0.1:7865`，`formFromConfig` 读取 `config.listen`），`formToPatch` 输出去空白后的 `listen`；`CONFIG_FIELD_LABELS`、改动区域（“服务监听”）与比较规范化（trim）同步，并列入 `IMPORT_INDEPENDENT_FIELDS`。
- 面板：新增 `src/ui/config/ListenAddressPanel.tsx`，在“连接与路由”页签以折叠区展示已保存地址、当前进程健康采样地址、保存后需重启提示（已保存与当前进程不同时高亮）及 `host:port` 输入（`#config-listen`）；`ConfigPage` 传入 `config.listen` 与 `health?.listen`。
- 样式：`config.css` 新增 `.listen-settings*`，窄屏下输入占满行。
- 测试：扩展 `test/ui-config-form-state.test.ts`（listen 回环、改动区域/标签、导出与保存）、`test/ui-config-page.test.tsx`（面板渲染）、`test/config-draft-diff.test.ts`（listen 差异）；新增 `test/ui-listen-settings.test.tsx`（状态/重启提示/输入更新）。

## 2026-12-30 · 配置草稿字段级差异预览

在配置页“待应用”浮层中可查看未保存草稿与当前已保存配置的公开字段差异，保存前核对具体值变化。

- 服务端：新增 `ConfigDraftDiff` 类型、`ConfigStore.previewDraftDiff(patch, revision)` 与 `POST /api/config/diff?revision=...`；与保存同用 `buildPatchedConfig` + `validateConfig` + OAuth 绑定校验，经 `buildPublicConfig` + `diffPublicConfigs` 返回脱敏差异（最多 200 项）；只读不落盘，缺 revision 400、过期 409、非法 patch 400。
- 配置页：`ConfigPage` 接收 `formRevision`（由 `useStudioPageModels` 传入），在 `.config-draft-changes` 浮层新增“字段级差异”区块与“查看字段差异 / 刷新差异”按钮；点击调用 `/api/config/diff` 并用共享 `ConfigDiffView` 展示“当前 / 草稿”值与“保存后使用草稿值”；加载、错误与草稿变更重置状态；导入连接冲突或草稿版本未就绪时禁用按钮。
- 样式：`config.css` 新增 `.config-draft-diff*`，`.config-draft-panel > p` 限定直接子元素避免影响差异空态。
- 测试：新增 `test/config-draft-diff.test.ts` 与 `test/ui-config-draft-diff.test.tsx`。

## 2026-12-30 · 配置导入差异预览

在配置页“备份与迁移”选择导入文件后，直接显示导入内容与当前已保存配置的脱敏字段级差异，确认覆盖前即可核对影响范围。

- 预览接口：新增 `POST /api/config/import/preview`（`ConfigStore.previewImport`），按与真实导入相同的 `mergeConfig(DEFAULT_CONFIG, value, "replace")`、`validateConfig` 与 OAuth 绑定校验生成导入后的有效配置，再用 `buildPublicConfig` 生成公开视图并由 `diffPublicConfigs` 输出差异（最多 200 项并带 `truncated`）；只读、不写配置、不递增 revision、不创建备份，响应不含密钥值。
- 共享差异视图：抽取 `src/ui/config/ConfigDiffView.tsx`，备份对比与导入预览共用标签/当前值/目标值列表与空态；备份面板行为与类名保持不变。
- 导入工作流：`useConfigImportWorkflow` 在文件解析通过后自动请求预览，`importPreview` / `importPreviewState` / `importPreviewError` / `retryImportPreview` 随候选文件管理；选择新文件、清除选择或成功导入会作废旧预览响应，失败可重试。
- 导入面板：`ConfigImportExportPanel` 在摘要与确认区之间显示加载、错误重试、无差异与差异列表（“当前 / 导入文件”，标注“导入后使用文件值”）。
- 测试：新增 `test/config-import-preview.test.ts`（接口差异、无密钥泄露、只读不落盘、非法输入 400）与 `test/ui-config-import-preview.test.tsx`（自动加载、旧响应忽略、错误重试、清除）；扩展 `test/ui-config-import-export-panel.test.tsx`、`test/ui-config-import-navigation.test.tsx`。

## 2026-12-30 · 配置档案查找筛选

在配置页“档案”页签增加跨 Codex / Claude 的档案查找，档案较多时也能快速定位。

- 查找栏：`ConfigProfilesPanel` 新增共享“查找档案”输入（`.profile-filter-bar`，`role="search"`）、当前展示范围计数（`role="status"`）与条件“清除查找”按钮；查找状态由 `ConfigPage` 持有，切换 Codex / Claude / 全部范围时保留。
- 匹配规则：`profileMatchesQuery`（`profile-utils.ts`）对空白查询直接匹配；非空查询按空白分词并全部命中（AND），大小写不敏感，覆盖名称、ID、Host、URL、模型覆盖、Claude 模型映射、协议、压缩模式、凭据数量与 OAuth 连接。
- 列表与排序：`ProfileScopeCard` 仅渲染匹配档案，状态条追加“匹配：N”；无匹配显示虚线空态与提示；查找期间禁用拖拽手柄与方向键排序（提示“清除档案查找后可调整顺序”），清除后恢复。当前运行时与选中档案仍从完整列表解析。
- 定位联动：从厂商连接卡“定位档案”时先清空查找，避免目标卡片被过滤隐藏。
- 样式：`config.css` 与 `responsive.css`（≤760px 输入占满行、清除按钮 44px）。
- 测试：扩展 `test/ui-profile-utils.test.ts`；新增 `test/ui-config-profile-filter.test.tsx`（SSR 过滤/范围计数/空态，jsdom 输入、清除、禁用排序与状态保留）。

## 2026-12-30 · 日志诊断操作补全：错误复制、正文下载、分组 CSV 与清理回收反馈

补全日志排查中最常用的几个动作。

- 错误复制：`LogDetailRow` 的“请求异常”区新增“复制错误”按钮（`aria-label="复制错误信息"`），复制 `logErrorDetail(entry)` 完整文本；`logs.css` 增加 `.log-detail-error-head` 布局。
- 正文下载：`LogStoredBodyViewer` 每个阶段在“复制正文”旁新增“下载正文”（`compactgate-body-<request_id>-<stage>.txt`）。
- 样本分组 CSV：`LogSampleGroups` 导出 `LOG_SAMPLE_CSV_HEADER` / `serializeLogSampleGroupsCsv` / `downloadLogSampleGroupsCsv`，工具栏新增“导出分组 CSV”，导出当前检索与排序后的可见分组（调用/失败/成功率/平均耗时/首响应/首响应后/生成速度/最近结果，不含正文）。
- 清理反馈：`LoggingStoragePanel` 清理历史正文成功时在字节字段有效时显示“回收 X”。
- 测试：新增 `test/ui-log-detail-error-copy.test.tsx`；扩展 `test/ui-log-stored-body.test.tsx`、`test/ui-log-status.test.ts`、`test/ui-log-sample-open-logs.test.tsx`、`test/ui-logging-storage-panel.test.tsx`。

## 2026-12-29 · 配置页补全：请求超时编辑与日志存储当前占用

把后端已有但 Studio 无法编辑的请求超时接入配置页，并在日志存储页显示当前占用。

- 请求超时：`ConfigFormState` 新增 `timeoutPrimaryMs` / `timeoutCompactMs` / `timeoutClaudeMs`（`emptyForm` 默认 120000/900000/900000，`formFromConfig` 读取 `config.timeouts`），`formToPatch` 通过 `boundedTimeoutMs` 输出 `timeouts`（空白/非法值省略，超过 2147483647 截到上限）；`CONFIG_FIELD_LABELS` 与改动区域（“请求超时”，routes 页签）同步。新增 `src/ui/config/TimeoutSettingsPanel.tsx`，在“连接与路由”页签底部以折叠区展示三档超时与说明。
- 日志存储占用：抽取共享 `src/ui/shared/StorageUsageMeter.tsx`（健康运行时与配置页共用，样式移至 `primitives.css` 的 `.storage-usage-*`）；`LoggingStoragePanel` 新增“当前占用”区块，显示最近健康采样的 SQLite 与抓包占用/上限/百分比/进度条（未启用抓包显示“未启用”）；`useStudioPageModels` 将 `health` 传入 `ConfigPage`。
- 测试：扩展 `test/ui-config-form-state.test.ts`（超时回环、改动区域/标签）、`test/ui-logging-limit-draft.test.ts`（空白省略与上限截断）、`test/ui-config-page.test.tsx`（超时面板渲染）、`test/ui-logging-storage-panel.test.tsx`（占用显示与抓包未启用）；`test/ui-health-runtime.test.tsx` 跟进共享类名。

## 2026-12-29 · 健康页存储占用与健康 JSON 导出

让日志库与抓包目录的实际占用可见，并支持复制/下载原始健康响应用于排障。

- 服务端：`LogPersistenceHealth` 新增 `database_bytes` / `database_max_bytes`（`RequestLogger.getPersistenceHealth` 统计 SQLite 主文件、WAL 与 SHM）；`HealthResponse` 新增 `capture: { directory, bytes, max_bytes }`，由 `DebugCaptureWriter.usage()` 提供只读估算（不触发目录扫描；尚未扫描为 `null`，目录尚不存在时记为 `0`），`healthForConfig`、`createStudioSnapshot`、`runtimeStudioSnapshot` 与 `/api/health` 传递 `captureWriter`。
- UI：`HealthRuntimeSection` 的“日志库持久化”卡片显示数据库与抓包目录占用/上限、百分比与进度条（≥80% 警告、≥100% 危险；未启用抓包显示“未启用”，首次扫描前显示“统计中…”）；`format.ts` 新增 `formatByteSize`。`HealthDetailGrid` 的原始健康响应新增“复制 JSON / 下载 JSON”工具栏（`compactgate-health.json`）。
- 测试：新增 `test/health-storage.test.ts`（健康响应占用字段、空目录与不存在目录估算、未启用抓包）；扩展 `test/ui-health-runtime.test.tsx`（占用/进度条/统计中状态与 JSON 操作按钮）。

## 2026-12-29 · 配置备份差异预览（恢复前对比当前配置）

恢复前先看清备份会改什么，避免盲目覆盖运行配置。

- 服务端：新增 `GET /api/config/backups/diff?backup_id=...`（`ConfigStore.diffBackup`），在写队列内读取备份并校验/归一化，用公开配置视图计算脱敏差异；`src/server/config-backup-diff.ts` 输出中文标签的 `ConfigBackupDiffEntry { path, label, current, backup }`（覆盖监听、超时、四条路由、模型映射、场景映射、日志、Primary 调度、搜索回退、档案与 URL 预设，最多 200 项并带 `truncated`），不返回密钥明文、不写配置。
- UI：`ConfigBackupsPanel` 每份备份新增“对比当前配置”开关，行内展示加载态、无差异提示、失败重试与“当前 / 备份”差异列表；恢复、删除或刷新列表会关闭对比，快速切换会作废旧请求；`config.css` 增加差异面板与 ≤600px 单列布局。
- 测试：新增 `test/config-backup-diff.test.ts`（字段差异、不泄露直填密钥/请求头值、无差异、非法/不存在/损坏备份拒绝）；扩展 `test/ui-config-backups.test.tsx`（展开/收起对比、差异渲染、空差异与失败重试）。

## 2026-12-29 · 修复日志详情头部在操作按钮较多时被压成竖排

展开请求日志详情时，请求方法/路径标题被右侧全部筛选、复制按钮挤到每行一个字符；本轮只调整布局，不改变按钮或筛选行为。

- `logs.css`：`.log-detail-header` 允许换行并增加行间距；`.log-detail-identity` 设置 `flex: 1 1 320px` 保留可读宽度；`.log-detail-actions` 由 `flex-shrink: 0` 改为 `flex: 0 1 auto; min-width: 0; max-width: 100%`，按钮放不下时整体换到下一行并在内部换行，不再压缩请求标题。
- 验证：隔离预览 1440×900 展开 502 日志后，标题 `POST /v1/responses` 为 152×21 单行、身份区宽 1092、操作区宽 1064 独占下一行；390×844 无横向溢出。

## 2026-12-29 · 路由试算支持未保存配置草稿（草稿试算）

在保存前验证配置草稿的分流结果，避免为试算先覆盖运行中的配置。

- 服务端：`POST /api/test-route` 支持可选 `draft` 与 `revision`，通过 `configStore.previewPatch(draft, revision)` 按已保存配置应用并校验草稿（与 `PATCH /api/config` 同形状），不写入、不递增 revision；响应带 `used_draft: true`。缺少 revision / 草稿不是对象返回 400，草稿校验失败 400，revision 过期 409；未传 `draft` 保持原行为。
- 客户端：`useRoutePreviewAction` 新增草稿选项与 `includeDraft` 开关（默认关闭），提交时附带 `draft` 与 `revision`；切换开关或继续编辑草稿会清除旧的草稿试算结果，保存/丢弃草稿后自动关闭；草稿未就绪或冲突时在试算区报错。
- 面板：`ConfigPreviewPanel` 在存在未保存草稿时显示“使用未保存草稿试算”勾选项与说明，结果标题在草稿试算时显示“未保存草稿”标签并注明不影响运行配置；`config.css` 增加对应样式。
- 测试：新增 `test/route-preview-draft.test.ts`（草稿试算不落盘、缺 revision/非法形状/非法值/过期 revision 拒绝）与 `test/ui-route-preview-draft.test.tsx`（默认不发送草稿、勾选后发送、草稿编辑与切换清除旧结果）；扩展 `test/ui-config-preview-panel.test.tsx` 的标记断言。

## 2026-12-29 · 配置页服务端版本备份管理（列表、恢复、删除）

把已存在的 `/api/config/backups` 能力接入 Studio“备份与迁移”页，用户无需手动下载 JSON 即可恢复或清理自动版本备份。

- 共享类型：`ConfigBackupMetadata` 从 `config-file-repository.ts` 移到 `src/shared/types.ts`，服务端保留 re-export，前端与后端共用 `{ id, created_at, size_bytes }`。
- 配置动作：`useConfigActions` 新增 `restoreConfigBackup(backupId)`（POST 恢复并带 `confirm: true`，成功后用 `setConfig(nextConfig, formFromConfig(nextConfig))` 采用恢复后的配置与表单、清理保存错误并刷新健康）与 `deleteConfigBackup(backupId)`（DELETE 带确认）。
- 备份面板：新增 `src/ui/config/ConfigBackupsPanel.tsx`，挂载时读取 `/api/config/backups`，展示最新备份/时间/大小与“刷新备份”；恢复与删除均需行内二次确认，恢复提示在存在草稿时说明会丢弃未保存草稿；操作成功后重新读取轮换后的列表并显示成功反馈，读取失败可重试。`config.css` 增加备份列表、确认块与 ≤600px 布局。
- 测试：新增 `test/ui-config-backups.test.tsx`（列表加载、恢复确认与草稿提示、删除确认、读取失败重试与列表刷新）；`test/ui-config-page.test.tsx` 断言备份页包含“版本备份”区块。

## 2026-12-29 · 正文检查器匹配导航（当前匹配高亮与自动滚动）

补全 Round 64 正文查找的定位体验：查找命中后可在匹配之间跳转，不再需要手动滚动长正文。

- 匹配导航：`LogBodyContent.tsx` 记录 `activeMatch`，查找框支持 `Enter`（下一个）/ `Shift+Enter`（上一个），并在有匹配时渲染“↑ / ↓”按钮（`aria-label="上一个匹配"` / `"下一个匹配"`）；查询、正文或视图切换时重置到首个匹配。
- 高亮与滚动：匹配计数改为“当前位置 / 已高亮数 处”（超出高亮上限时追加“共 N 处”）；当前匹配增加 `is-current` 与 `data-match-index`，并在匹配变化时调用 `scrollIntoView({ block: "nearest" })` 滚动到可见位置；SSE 事件卡片按跨事件全局索引保持当前匹配。
- 样式：`logs.css` 增加 `.log-body-match.is-current` 反色高亮与 `.log-body-match-nav` 按钮组样式。
- 测试：扩展 `test/ui-log-body-content.test.tsx` 覆盖计数、上下按钮、Enter/Shift+Enter、视图切换重置与跨 SSE 事件匹配导航。

## 2026-12-29 · 配置草稿审阅与快捷保存（改动明细、⌘S / Ctrl+S、命令面板保存）

让配置页在保存前能看清具体改了什么，并支持编辑器习惯的快捷保存。

- 字段改动分组：`src/ui/config/config-form-state.ts` 新增 `CONFIG_FIELD_LABELS`（覆盖全部 `ConfigFormState` 字段，新增字段会在类型检查时暴露缺失标签）与 `changedConfigFieldGroups(config, form)`，按 `连接与路由 / 模型 / 搜索回退 / 日志存储` 分组返回改动字段中文标签；`changedConfigTabs` 复用同一 `configTabForField` 映射，`importConnectionConflict` 仍不计入。
- 页头改动面板：`ConfigPage.tsx` 有未保存改动时将状态胶囊渲染为 `<details class="config-draft-changes">`，显示“待应用：区域 · N 项”，展开列出各页签的具体改动字段与保存说明；干净状态仍显示“与已保存配置一致”。`config.css` 增加浮层与 ≤600px 静态展开样式。
- 快捷保存：`studio-commands.ts` 新增 `isConfigSaveShortcut`（⌘S / Ctrl+S，忽略 Alt/Shift/重复按键）与 `saveShortcutLabel`；`ConfigPage` 在存在草稿时监听窗口 keydown，排除 `dialog[open]` / `role="dialog" aria-modal="true"` 与保存中状态后调用 `actions.saveConfig()`；`useConfigActions.saveConfig` 改为可选事件参数；保存按钮补充 `title` 与 `aria-keyshortcuts`。
- 命令面板与快捷键帮助：`buildStudioCommands` 新增可选 `onSaveConfig`，`StudioApp` 仅在配置页有未保存草稿时传入“保存配置草稿”命令（hint 为平台保存快捷键）；`KeyboardHelpDialog` 新增“配置页”分组列出保存快捷键。
- 测试：扩展 `test/ui-config-form-state.test.ts`（干净/跨页签/搜索回退/场景/导入冲突分组）、`test/ui-config-page.test.tsx`（改动面板与干净状态）、`test/ui-command-palette.test.tsx`（保存命令与快捷键识别）、`test/ui-keyboard-help.test.tsx`（配置页分组）；新增 `test/ui-config-save-shortcut.test.tsx` 覆盖 Meta/Ctrl+S、Alt/Shift/repeat 与对话框打开时不触发。

## 2026-12-29 · 日志搜索扩展到显示与筛选元数据

补全日志搜索字段，使搜索框能命中界面已显示或可筛选的元数据，不再只覆盖请求 ID、源/目标模型、路径、端点、Host、摘要与状态码。

- 服务端：`logger-helpers.ts` 的 `LOG_SEARCH_COLUMNS` 增加 `route`、`method`、`request_type`、`reasoning_effort`、`response_model`、`compaction_mode`、`stream_outcome`、`claude_scene`、`key_name`、`profile_id`、`profile_name`、`error_summary`；仍使用参数化 `LIKE ... ESCAPE '\'`，不改变字面匹配、通配符转义与 ASCII 大小写折叠规则。
- 客户端实时合并：`log-utils.ts` 的 `logEntryMatchesSearch` 同步上述字段，保证 SSE 实时插入/快照与 SQLite 分页搜索结果一致。
- 日志页：搜索框占位改为“模型 / 请求 ID / 档案 / 凭据 / 错误”，并补充可搜索字段的 `title` 提示。
- 测试：`test/logger.test.ts` 新增跨字段搜索回归，逐项验证路由、方法、请求类型、推理强度、响应模型、压缩模式、结果分类、Claude 场景、Host、凭据、档案 ID/名称、错误摘要与请求 ID 在 SQLite 与实时合并中一致命中。

## 2026-12-29 · 日志正文检查器（JSON 格式化、SSE 事件流与正文查找）

把抓包与 SQLite 正文从原始文本墙升级为可读检查器，不改变抓包存储、解码上限或 API 响应结构。

- 共享格式化：新增 `src/ui/logs/body-format.ts`，`formatJsonText` 用词法扫描格式化 JSON 并保留原始数字/字符串字面量（不经过 `JSON.parse` 值往返，避免大整数精度丢失）；`parseSseEvents` 解析 `event:`/`data:`/`id:` 帧、多行 data 与注释，`analyzeBodyText` 区分 JSON / SSE / 文本；`findBodyMatches` 提供大小写不敏感的正文查找并返回精确总数。
- 正文查看器：新增 `src/ui/logs/LogBodyContent.tsx`，默认以“格式化”展示 JSON、以“事件”卡片展示 SSE（事件名、id、字符数、格式化后的 data），支持一键切回“原始”、正文查找高亮与匹配计数；SSE 超过 200 个事件时只渲染前 200 个并提示切换原始视图。
- 接入：`LogCaptureViewer.tsx` 的抓包正文与 `LogStoredBodyViewer.tsx` 的 SQLite 正文统一改用 `LogBodyContent`，复制按钮仍复制原始正文；`logs.css` 增加视图切换、查找框、高亮与事件卡片样式，窄屏搜索框占满整行。
- 测试：新增 `test/ui-log-body-format.test.ts`（大整数/指数保留、空容器、非法 JSON、SSE 多帧、查找边界）与 `test/ui-log-body-content.test.tsx`（格式化/原始切换、查找高亮、SSE 卡片、空正文）；更新 `test/ui-log-stored-body.test.tsx` 断言默认格式化视图与原始切换。

## 2026-12-29 · Studio 交互流畅度（页面预取、健康导航定位、筛选浮层短视口适配）

- 页面预取：新增 `src/ui/app/studio-page-chunks.ts` 集中声明懒加载页面与 `preloadStudioPage(page)`；`StudioPageOutlet.tsx` 改用集中导出，`StudioSidebar.tsx` 导航项在 `onMouseEnter` / `onFocus` 时预取对应 chunk（失败静默，等真实加载时再处理错误）。
- 健康导航定位：`HealthPage.tsx` 将七个区块定义提为 `HEALTH_SECTIONS`，监听 `scroll`（捕获阶段，覆盖工作区与移动端主滚动区）与 `resize` 计算当前区块，导航按钮同步 `is-active` 与 `aria-current="location"`；`health.css` 增加激活态配色。
- 筛选浮层视口适配：`LogsPage.tsx` 为 `.logs-filter-panel` 增加 ref 与 `useLayoutEffect`，桌面端测量工具栏上下可用空间，空间不足时加 `is-up` 并翻转到工具栏上方，最大高度限制在可用空间内（移动端静态流式面板不干预）；`logs.css` 增加 `.logs-filter-options.is-up .logs-filter-panel` 定位规则。
- 测试：`test/ui-health-runtime.test.tsx` 增加初始激活锚点断言；`test/ui-log-filter-toolbar.test.tsx` 增加短视口翻转与高度限制断言。

## 2026-12-29 · 配置页签未保存改动标记

在配置页六个页签上标出哪些页签包含未保存草稿字段，避免在长表单间切换后找不到改动位置。

- 状态计算：`config-form-state.ts` 新增 `changedConfigTabs(config, form)`，基于既有 `changedFormFields` 把改动字段映射到连接与路由、模型、搜索回退、日志存储四个表单页签（`importConnectionConflict` 不计入，未知连接字段回退到 routes，未来字段不会静默丢失标记）。
- 页签 UI：`ConfigPage.tsx` 为有改动的页签增加 `is-dirty` 类、`data-dirty="true"`、`title="此页签有未保存改动"` 与 `aria-hidden` 的 `.config-tab-dirty` 圆点；`config.css` 增加 6px 琥珀色圆点样式，不改变页签可访问名称与文本。
- 测试：`test/ui-config-form-state.test.ts` 增加 `changedConfigTabs` 对干净表单、模型/路由/日志/搜索回退、场景映射与导入冲突的断言；`test/ui-config-page.test.tsx` 增加仅改动页签显示圆点的渲染断言。

## 2026-12-29 · 日志页 CSV 导出与共享 CSV 序列化

补全日志页与分析页的导出矩阵：日志页新增与 JSON 同一脱敏白名单的 CSV 下载，并把重复的 CSV 序列化实现抽到共享模块。

- 共享序列化：新增 `src/ui/shared/csv.ts`（`csvField`、`csvDocument`、`downloadCsv`）；`analytics-data.ts` 的用量/模型/档案/端点/场景/时段 CSV 改用共享实现，输出格式与文件名不变（UTF-8 BOM、RFC 4180 转义、`text/csv;charset=utf-8`）。
- 日志 CSV：`log-export.ts` 新增 `LOG_CSV_HEADER`（31 列）、`serializeLogCsv`、`logCsvFilename`、`downloadLogCsv`，逐行复用 `buildLogDiagnosticsBundle` 白名单，不含正文、请求头、凭据标签、自由文本错误与抓包路径；文件名 `compactgate-logs-<ISO 时间戳>.csv`。
- 日志页：`LogsPage.tsx` 页头新增“导出 CSV”按钮（`.logs-export-csv`），与“导出 JSON”并列，空列表时禁用。
- 测试：`test/ui-log-export.test.tsx` 新增 CSV 列/转义/脱敏/文件名测试，并验证按钮触发 `.csv` 下载与空态禁用。

## 2026-12-29 · 日志读取快照缓存与档案/场景查询索引

降低重复统计轮询与筛选分页的 SQLite 读取成本，不改变统计字段、筛选语义或 API 响应结构。

- 读取缓存：新增 `src/server/log-read-cache.ts`（规范化 key + 按 SQLite `PRAGMA data_version` 整批失效的 LRU，默认 8 项）；`log-stats-worker.ts` 缓存统计核心快照与日志页快照，数据库任何连接提交后自动失效。带 `includeOverview` 的完整统计只缓存行聚合，每次响应重新计算 1 分钟/5 分钟时间窗与 `generated_at`，并保留完整/用量视图各自的 `range` 回显语义；`logger-analytics.ts` 导出 `readLogStatsOverview` 供 worker 复用。
- 查询索引：`logger-migrations.ts` 新增两个部分索引 `idx_request_logs_profile_id(profile_id, id DESC)` 与 `idx_request_logs_scene_id(claude_scene, id DESC)`（`WHERE ... IS NOT NULL`）；档案/场景日志页查询计划由 `SCAN request_logs` 变为 `SEARCH ... USING COVERING INDEX`，写放大受限于非空行。
- 测试：新增 `test/log-read-cache.test.ts`；扩展 `test/log-stats-reader.test.ts`（索引计划、缓存命中下 overview 重算与写入失效）与 `test/logger.test.ts`（新索引断言；120 KiB 字节上限测试按新增索引校准为 128 KiB，保持“先清正文、保留元数据”的验证目标）。

## 2026-12-29 · 表格可读性收敛（日志完整列、仪表盘模型路径与分布行、用量时段明细、总览端点列）

消除桌面宽度下表格单元格被横向裁切的问题，不改变接口、字段语义或数据来源。

- 日志页（`logs.css`）：完整列最小表宽 1080px → 1100px、单元格左右内边距 8px → 6px，并按实测内容重分配 12 列宽度（响应模型 11.7%、Host 11.3%、凭据 10.1%、端点 9.1%，类型/吞吐 11% → 7.6%）；1440px 下响应模型、Host、凭据与端点不再截断，1280px 下改为表体横向滚动且单元格内容不裁切；`LogRowCells.tsx` 凭据单元格 tooltip 包含档案名，过长档案名省略时可悬停查看完整内容。
- 仪表盘（`responsive.css`、`dashboard.css`、`AnalyticsDashboardPage.tsx`）：桌面详情网格由 2fr/1fr 改为单列 6 行，趋势图与“来源分布 / 响应模型”各占一行两列，模型路径表全宽展示（1440/1280/1024 面板宽度 1140/980/984，表格 0 横向溢出）；模型路径 Host / 请求模型 / 上游模型单元格补充 `title`。
- 用量页（`dashboard.css`）：时段明细表去掉 820px 固定最小宽度并压缩单元格内边距，1440/1280/1024 下 8 列完整显示（面板 615/528/530，表宽 589/502/504，无横向滚动），窄屏仍在面板内横向滚动。
- 总览（`logs.css`）：最近请求表状态/类型/耗时 7% → 6%，端点 10% → 13%；1280px 下 `/v1/messages` 不再截断。

## 2026-12-29 · Studio 跨页布局收敛（用量筛选单行、仪表盘图表前置、总览排序与空错误折叠、健康区块导航）

按跨页布局审计结论收敛用量、仪表盘、总览与健康页的首屏空间和阅读顺序，不改变任何接口、筛选语义或数据来源。

- 用量页筛选栏：`responsive.css` 删除 761–1360px 两列规则，新增 981–1360px 单行五列与 761–980px 两列（首项整行）规则；1440/1280/1024 筛选栏高度 211px → 81px，数据网格顶部 471/523px → 341/393px。
- 仪表盘：`AnalyticsDashboardPage.tsx` 将“响应耗时与生成速度”从图表前移至详情区第 3 行（趋势图/分布图/模型路径之后、模型与端点耗时表之前），“查看该统计范围日志”从页头操作区移入筛选栏末尾；`dashboard.css` / `responsive.css` 将延迟卡片改为全宽 4 列（≤1180px 两列），1280 页头高度 109px → 61px，首个面板顶部 758/806/810px → 369/369/421px。
- 总览：`DashboardPage.tsx` 将最近请求与最近错误移到“当前运行配置”之前；`DashboardRecentErrors.tsx` 无错误时折叠为 62px 紧凑卡片并移除空态块（`dashboard.css` `.dashboard-errors.is-empty`）；1440 最近请求顶部 957px → 439px，最近错误 250px → 62px，页面总高 1430px → 1242px。
- 健康页：`HealthPage.tsx` 顶部新增 7 项区块锚点导航（`health.css` `.health-section-nav`、`scroll-margin-top`），`HealthDetailGrid.tsx` 提供 `id="health-detail"`；五个区块移除重复的“运行时”眉标。
- 测试：更新 `test/ui-dashboard-errors.test.tsx`（空错误折叠卡片断言），扩展 `test/ui-health-runtime.test.tsx`（区块导航与无重复眉标断言）。

## 2026-12-29 · 日志筛选工具栏收拢（主行 + “更多筛选”浮层分组）

把日志页 17 个常驻筛选收拢为一行主工具栏和按需展开的浮层，回收表格垂直空间并降低视觉噪音。

- 主行：`LogsPage.tsx` 将搜索、通道、状态、快捷时间范围、日期范围与“只看错误”固定在 `.logs-toolbar` 主行；`LogSavedViews` 并入工具栏，提供方计数保留在工具栏右侧。
- 高级筛选：其余 15 个下拉收进 `<details class="logs-filter-options">` 的“更多筛选”按钮与 `.logs-filter-panel` 浮层，按“来源 / 结果 / 耗时与速度”三组排布，按钮显示已激活数量角标，摘要文本保留在 `summary` 内供无障碍/测试读取；桌面浮层绝对定位于工具栏下方覆盖表格（不改变表格顶部位置），Esc、点击外部（忽略 `CustomSelect` portal）或“收起”关闭；`max-width: 760px` 改为静态流式面板。
- 样式：`logs.css` 重写筛选工具栏/浮层/分组/摘要按钮样式；`responsive.css` 更新窄屏网格布局（搜索 + 只看错误首行、通道/状态两列、时间/日期/更多筛选/保存视图/计数逐行）。
- 测试：更新 `test/ui-log-feed.test.tsx` 折叠断言并新增激活计数/分组断言；新增 `test/ui-log-filter-toolbar.test.tsx`（浮层开关、Esc/外部点击/收起、主行与分组结构）。
- 实测（1440×1000）：表格顶部 448px → 238px，表格可见高度 516px → 726px；1280×900 顶部 477px → 258px、高度 387px → 606px；1024×768 顶部 529px → 309px、高度 211px → 431px（可见行数约 3 → 6）。

## 2026-12-29 · 档案用量分析（用量视图 `by_profile`、用量页档案面板与样本按档案分组）

把第 55 轮的档案统计维度补齐到用量视图与样本概览：用量视图返回完整 Token 构成的 `by_profile`，用量页新增可排序、可导出的“档案用量”面板，仪表盘档案分布补充缓存命中率，样本分组按档案拆分并回写档案筛选。

- 共享类型：`LogProfileBucket` 扩展为 `usage_observed_requests`、`input_tokens`、`output_tokens`、`cache_read_tokens`、`cache_creation_tokens`、`reasoning_tokens`、`average_generation_tps` 等字段；`LogUsageStatsSnapshot` 不再排除 `by_profile`。
- 统计后端：`logger-analytics.ts` 把 `profile` 聚合移出完整视图分支，用量与完整视图共用 `by_profile`（按 `profile_id` 分组，含未记录 `null` 组，Top 12）。
- 用量页：新增“档案用量”表格（档案、请求、错误、输入、输出、缓存读取、缓存创建、缓存命中率、总 Token、平均耗时、生成速度），支持点击表头排序（`UsagePreferences.profileSort`，默认不写入 URL，非默认写入 `#usage?profile_sort=&profile_dir=`）、导出 `compactgate-usage-profiles-*.csv` 与按档案下钻日志；`.usage-data-grid` 增加一行并更新 981px 媒体查询行号。
- 仪表盘与样本：仪表盘“档案分布”行 meta 增加 `缓存 X%`；`LogSampleGroups` 分组键加入 `profile_id`，显示、检索与 `aria-label` 包含档案，`LogSampleGroupTarget.profile_id` 经 `onLogSampleFilter` 写回日志档案筛选；`LogSamplesPage` 传递 `profileOptions`。
- 测试：更新 `test/log-stats-reader.test.ts`、`test/server-log-analytics.scenarios.ts`、`test/ui-analytics-profile-filter.test.tsx`、`test/ui-drilldown-route.test.tsx`、`test/ui-log-sample-open-logs.test.tsx` 与用量快照夹具。

# 变更与验证记录

## 2026-12-29 · 档案统计维度（`by_profile`、统计筛选与面板）

把第 54 轮进入日志的路由档案扩展为统计维度：完整统计新增 `by_profile`，`/api/logs/stats` 支持 `profile_id` 范围筛选，仪表盘与用量页新增“档案”筛选及 URL 偏好，仪表盘新增“档案分布”面板并可下钻日志。

- 统计后端：`src/shared/types.ts` 新增 `LogProfileBucket`、`LogStatsSnapshot.by_profile`（完整视图，`LogUsageStatsSnapshot` 排除）与 `range.profile_id`；`logger-analytics.ts` 的 `analyticsRowsSql` 投影 `profile_id` / `profile_name`，SQL 聚合 `by_profile`（按 `profile_id` 分组，`MAX(profile_name)`，含未记录 `null` 组，Top 12），`statsScopeFilter(route, scene, profileId)` 覆盖聚合、分位、趋势分位、最慢列表、`search_recovery`、`previous` 与 `overview`（空值 → `profile_id IS NULL`）。
- API：`GET /api/logs/stats?profile_id=` 解析档案范围（空值未记录组，超长 8192 返回 400 `logs stats profile filter is too long.`），`range` 回显 `profile_id`。
- 前端数据与 URL：`analytics-data.ts` 的 `fetchLogStats` / `useLogStats` 增加 `profileId`（`undefined` 全部 / `null` 未记录 / 字符串 ID）并纳入缓存键；`analytics-url.ts` 读写 `#analytics?profile_id=` 与 `#usage?profile_id=`；`AnalyticsShared.tsx` 新增 `profileFilterSelectOptions`、`profileFilterLabel`、`profileRowLabel`。
- 仪表盘与用量：两页筛选栏新增“档案” `CustomSelect`（配置档案 + 未记录档案 + 已不在配置值）；仪表盘 scope 提示包含档案，新增“档案分布”面板（点击按 `profile_id` 下钻）；`StudioPageOutlet` / `useStudioPageModels` 传递 `profileOptions` 并把下钻 `profile_id` 写入日志档案筛选；用量页 `matchesSelectedRange` / `tableKey` 纳入档案，未加载完成时继续禁用导出。
- 样式：`.usage-filter-bar` 桌面五列，761–1360px 折为两列。
- 测试：新增 `test/ui-analytics-profile-filter.test.tsx`；扩展 `test/log-stats-reader.test.ts`、`test/server-log-analytics.scenarios.ts`、`test/ui-drilldown-route.test.tsx` 与 analytics 测试夹具。

## 2026-12-29 · 请求日志档案维度（持久化与筛选）

把请求实际使用的路由档案写入请求日志，并在日志页按档案筛选与查看。详见本地报告 `docs/2026-12-29-log-profile-dimension.md`。

- 持久化与迁移：`request_logs` 新增可空 `profile_id` / `profile_name`（`logger-schema.ts` 表定义、`RECENT_LOG_FIELDS`、`MIGRATION_COLUMNS`），`RequestLogEntry` 增加同名字段；Claude 代理写入 `routing?.profileId/profileName ?? null`，OpenAI Primary / Compact 写入 `primarySelection?.profileId/profileName ?? requestProfile?.profileId/profileName ?? null`（经 `openai-proxy-transaction.ts` / `proxy-support.ts` 透传）。
- API 筛选：`GET /api/logs/recent?profile_id=` 按档案 ID 精确筛选（空值选择无档案行，超长 8192 返回 400 `Log profile filter is too long.`）；`LogPageOptions.profileId` 进入 `buildWhereClause`、`readFilteredFacets` 与 `pageAsync` 快路径。
- 日志 UI：`LogsPage` 新增“档案”下拉（选项来自 `PublicConfig.profile_scopes` 的 Codex/Claude 档案，含“未记录档案”与已不在配置的当前值）、摘要、chip、清除、保存视图、复制链接与导出；`LogDetailPanel` 显示档案并提供“筛同档案”；桌面凭据列与移动摘要卡显示档案名；`LogSamplesPage` 范围包含档案；`log-filter-url` / `log-feed-query` / `log-utils` / `useLogFeed` / `log-views` / `log-export` 贯穿 `#logs?profile_id=…` 与实时合并/重放。
- 测试：新增 `test/server-log-profile-filter.scenarios.ts`（活跃档案、显式档案、Claude 档案、空档案筛选、超长 400、旧库迁移）与 `test/ui-log-profile-filter.test.tsx`（实时匹配、下拉与 chip、API/URL/保存视图、详情字段与“筛同档案”）。

## 2026-12-29 · Claude 场景趋势图下钻与导出

让“Claude 场景趋势”图支持按场景/时段下钻日志并导出 CSV。详见本地报告 `docs/2026-12-29-scene-trend-interactions.md`。

- 图表交互：`AnalyticsSceneTrend.tsx` 图例项改为按钮（`aria-label` 为“查看 X 趋势日志”，按场景下钻）；柱段可点击（透明命中区移到柱段之后，柱段 `<g>` 携带逐段 `title` 与点击回调，按场景 + 该时段下钻）；读数默认选中最近有数据的时段，其下新增“查看该时段日志”按钮；meta 改为“按小时/天 · 请求数堆叠 · 点击柱段下钻”。
- 时段范围与导出：`analytics-data.ts` 新增 `sceneTrendBucketRange`（小时 → `[start, start+1h)` 无 `calendar_tz`；日历日 → `dateInputsToRange` 本地日范围）与 `sceneTrendCsv` / `downloadSceneTrendCsv`（`period,total,error_requests` + 六场景列）；仪表盘趋势面板头部新增“导出 CSV”，下钻保留统计范围的 `route`/`scene`（“查看该时段日志”无通道筛选时限定 `route=claude` 以匹配场景统计口径）。
- 样式：`dashboard.css` 增加图例按钮焦点/悬停、可点击柱段光标与时段按钮样式。
- 测试：`test/ui-analytics.test.ts`（时段范围与 CSV）、`test/ui-analytics-scene-trend.test.tsx`（默认读数、按钮/柱段/时段下钻属性）、`test/ui-analytics-breakdowns.test.tsx`（图例/柱段/时段下钻调用与参数）。

## 2026-12-29 · Claude 场景趋势图（`scene_trend` API 与仪表盘堆叠柱状图）

为仪表盘补齐 Claude 场景随时间变化的堆叠柱状图，并复用既有统计范围筛选。详见本地报告 `docs/2026-12-29-claude-scene-trend.md`。

- 共享类型/统计：`LogSceneTrendPoint` 与 `LogStatsSnapshot.scene_trend`（完整视图，按 UTC 小时与场景聚合 `requests` / `error_requests`，仅六种已知场景，遵守时间范围与 `route`/`scene` 筛选）；`LogUsageStatsSnapshot` 排除 `scene_trend`。
- 前端数据与组件：`groupSceneTrend` 复用 `groupTrend` 填充桶折叠小时/天；新增 `AnalyticsSceneTrend.tsx` 堆叠柱状图（固定 `CLAUDE_SCENES` 顺序配色、2px 段间间隙、图例合计、SVG `aria-label`、命中 `title` 与 `ChartReadout` 滑块读数、可展开数据表与空态）；`AnalyticsShared.tsx` 导出泛化 `ChartReadout`。
- 仪表盘与样式：`AnalyticsDashboardPage` 在存在场景数据时以 `.analytics-scene-grid` 并排渲染“Claude 场景”分布与“Claude 场景趋势”面板；`tokens.css` 新增 `--scene-*` 明/暗分类色 token（经 dataviz 校验器验证），`dashboard.css` 增加图例/柱段/数据表样式。
- 测试：`test/log-stats-reader.test.ts`、`test/server-log-analytics.scenarios.ts`、`test/ui-analytics.test.ts`、新增 `test/ui-analytics-scene-trend.test.tsx`、`test/ui-analytics-breakdowns.test.tsx`。

## 2026-12-29 · 统计按 Claude 场景筛选（API、仪表盘、用量页、URL 与下钻）

让 `/api/logs/stats` 与仪表盘/用量页支持按 Claude 场景限定统计，并复用日志页既有场景筛选下钻。详见本地报告 `docs/2026-12-29-claude-scene-stats-filter.md`。

- 共享类型与统计：`LogStatsSnapshot["range"]` 增加可选 `scene`；`logger-analytics.ts` 以 `statsScopeFilter(route, scene)` 生成 `AND route = ? AND claude_scene = ?`，覆盖聚合、分位、趋势、直方图、最慢列表、`search_recovery`、`previous` 与 `overview`，响应 `range` 回显 `scene`。
- API：`GET /api/logs/stats?scene=` 接受六个 Claude 场景（`isClaudeScene`），未知或空值 400 `logs stats scene must be default, long_context, background, web_search, thinking or image.`，与 `route` 独立叠加。
- 前端：`fetchLogStats`/`useLogStats` 增加 `scene` 参数与缓存键；`AnalyticsShared.tsx` 新增 `SCENE_FILTER_OPTIONS`；仪表盘与用量页筛选栏新增 `CustomSelect`“Claude 场景”，偏好 `sceneFilter` 写入 `#analytics?scene=` / `#usage?scene=`；仪表盘提示支持仅通道、仅场景与通道 + 场景组合；用量页范围提示与导出、表键纳入场景；下钻日志自动带上场景筛选；`dashboard.css`/`responsive.css` 调整用量筛选栏四列与中屏两列布局。
- 测试：`test/log-stats-reader.test.ts`、`test/server-log-analytics.scenarios.ts`、`test/ui-analytics-scene-filter.test.tsx`、`test/ui-analytics-url.test.tsx`、`test/ui-analytics.test.ts`。

## 2026-12-29 · Claude 场景统计维度与仪表盘面板（`by_scene`）

在 `/api/logs/stats` 完整视图与仪表盘补齐 Claude 场景统计，并复用第 49 轮的 `scene` 日志筛选下钻。详见本地报告 `docs/2026-12-29-claude-scene-analytics.md`。

- 共享类型：新增 `LogSceneBucket`（`scene` / `requests` / `error_requests` / `total_tokens` / `average_duration_ms`）；`LogStatsSnapshot` 新增 `by_scene`；`LogUsageStatsSnapshot` 的 `Omit` 列表加入 `"by_scene"`，用量视图不包含。
- 统计：`logger-analytics.ts` 的 `analyticsRowsSql` 投影 `claude_scene`，完整视图 UNION 增加 `scene` 分支，仅聚合 `claude_scene IN (CLAUDE_SCENES)` 的已知场景行（null、旧行、未知值不计入），遵守时间范围与 `route` 筛选，按请求数降序（同数按场景名）取 Top 12；JS 侧用 `isClaudeScene` 守卫。
- 仪表盘：`AnalyticsDashboardPage` 在次要分布网格之后渲染“Claude 场景”面板（仅 `by_scene.length > 0` 时显示），行内中文场景标签、请求数/占比（分母为场景请求合计）、错误与 Token、平均耗时，错误行 `is-error`，点击 `onOpenLogs({ ...range, scene })` 下钻到日志页既有 `scene` 筛选。
- 测试：`test/log-stats-reader.test.ts` 新增场景聚合/排序/route 筛选/usage 排除；`test/server-log-analytics.scenarios.ts` 补充 API 断言；`test/ui-analytics-breakdowns.test.tsx` 新增面板与下钻测试，6 个统计快照 fixture 补 `by_scene: []`。

## 2026-12-29 · Claude 场景进入请求日志（持久化列、筛选/视图/导出、日志详情）

把 Claude 场景路由的检测结果持久化到请求日志，并让日志筛选、保存视图、导出与详情完整支持场景维度。详见本地报告 `docs/2026-12-29-claude-scene-log-filter.md`。

- 存储与迁移：`request_logs` 新增可空列 `claude_scene`（`logger-schema.ts` 表定义、`RECENT_LOG_FIELDS`、`MIGRATION_COLUMNS` 自动迁移旧库）；`logger.ts` INSERT 与 `proxy-support.ts` / `openai-proxy-transaction.ts` 透传 `claudeScene`；`claude-proxy.ts` 在最终日志写入 `routing?.scene ?? null`，非 Claude 请求为 null；`rowToLogEntry` 读取并校验 `claude_scene`。
- API：`GET /api/logs/recent?scene=…` 支持 `default|long_context|background|web_search|thinking|image` 精确筛选（非法值 400 `Log scene must be default, long_context, background, web_search, thinking or image.`）；`LogPageOptions.claudeScene` 进入 `buildWhereClause`、过滤 facet 路径与 `pageAsync` 快路径判断；共享 `src/shared/claude-scheduling.ts` 导出 `isClaudeScene`。
- 日志页：新增“Claude 场景”`CustomSelect`、筛选摘要、chip 与清除；筛选状态进入 `LogFilterState` / `LogPageQuery` / URL 深链（`#logs?scene=…`）/ 保存视图 / 导出 JSON；`log-utils` 的实时合并与重放按 `claude_scene` 精确匹配；`LogDetailPanel` 显示 Claude 场景并提供“筛同场景”按钮，移动卡片透传；`logs.css` 修复移动端日志详情操作区窄屏横向溢出。
- 测试：新增 `test/server-log-scene-filter.scenarios.ts`（四场景落盘与 scene 筛选、非法值 400、旧库迁移 null 不匹配场景）与 `test/ui-log-scene-filter.test.tsx`（实时过滤、下拉/chip、API 参数、URL/视图/导出、详情展示与筛选按钮）。

## 2026-12-29 · 路由试算调度结果补全（档案名称、调度密钥、Claude 场景与文本字节）

让 `/api/test-route` 与路由页“路由试算”展示实际调度目标。详见本地报告 `docs/2026-12-29-route-preview-scheduling.md`。

- 共享类型：`RoutePreviewResponse` 新增 `profile_name`、`key_id`、`key_label`、`key_selection_reason`；`ClaudeKeySelectionReason` 移入 `src/shared/types.ts` 并由 `claude-key-pool.ts` 复用/重导出。
- Claude 密钥池：抽取只读 `chooseEntry` 选择核心；`select` 复用同一逻辑；新增只读 `previewKey(config, profileId, headers)` 返回 `{keyId, keyLabel, reason}`（单一直填密钥或空池返回 null），不递增在途、不清理粘性、不修改健康。
- 预览接口：`previewClaudeRoute` 输出 `profile_name`；`test-route` 为 Primary 自动选择补齐 `profile_id` / `profile_name`（按配置解析真实档案名）/ `profile_selection_reason` / `key_id` / `key_label`，为显式档案补齐 `profile_name`，为 Claude 补齐密钥预览字段。
- 路由试算面板：`ConfigPreviewPanel` 显示“档案选择”（名称 + 来源/原因标签）、“Claude 场景”（中文标签 + 文本字节）与“调度密钥”（标签/ID + 选择原因标签）；`config.css` 新增 `.config-preview-profile` / `-tag` / `-note`。
- 测试：`test/claude-key-pool.test.ts` 新增 3 个 `previewKey` 用例；新增 `test/server-route-preview-scheduling.scenarios.ts`（Primary 池化档案/显式档案、Claude 场景/显式档案与只读密钥预览、无密钥泄露）；`test/server-claude-scene-routing.scenarios.ts` 补 `profile_name` / `scene_text_bytes` 断言；`test/ui-config-preview-panel.test.tsx` 新增展示用例。

## 2026-12-29 · 调度事件时间线（健康快照 scheduling_events、健康页“最近调度事件”）

为 Primary 与 Claude 调度增加有界进程内事件记录，并在 `/api/health` 与健康页暴露。详见本地报告 `docs/2026-12-29-scheduling-events.md`。

- 事件模型：`src/server/scheduling-events.ts` 新增 `SchedulingEventBuffer`（每作用域最多 25 条，最新在前）与 `mergeSchedulingEvents`（合并按时间倒序、最多 40 条）；共享类型新增 `SchedulingEventScope`、`SchedulingEventKind`、`SchedulingEvent` 与 `HealthResponse.scheduling_events`。
- 状态记录：`PrimaryFailoverState` 记录 `force_set` / `force_cancelled` / `force_consumed` / `candidate_reset` / `state_changed`；`ClaudeKeyPoolState` 记录 `key_reset` / `state_changed`；状态迁移只在派生状态实际变化时记录（原因取结果类别：success/auth/quota/rate_limit/transient 等）；名称在读取时按当前配置解析，不含密钥值或正文。
- 健康接口：`healthForConfig` 合并两个作用域的 `schedulingEvents(config)` 输出 `scheduling_events`（Studio 快照经同一函数自动包含）。
- 健康页：新增 `src/ui/health/HealthSchedulingEventsSection.tsx`（作用域徽标、中文事件描述、时间、空态/等待态），在“Claude 调度”与“搜索回退”之间渲染；`health.css` 新增 `.health-scheduling-events*` 样式。
- 测试：新增 `test/scheduling-events.test.ts`（缓冲上限/顺序/名称解析/合并）；`test/primary-failover.test.ts` 与 `test/claude-key-pool.test.ts` 各新增事件记录用例；`test/server-health-primary-failover.scenarios.ts` 与 `test/server-health-claude-scheduling.scenarios.ts` 增加事件断言；新增 `test/ui-health-scheduling-events.test.tsx`。

## 2026-12-29 · Primary 强制选择操作面（强制下一次选择、取消待生效强制）

在健康页“Primary 调度”区块补齐强制选择操作，并新增 `POST /api/primary-failover/force`。详见本地报告 `docs/2026-12-29-primary-failover-force.md`。

- 状态操作：`PrimaryFailoverState.forceNextProfileSelection(config, profileId)` 改为返回 boolean（非候选返回 false 且不修改状态）；新增 `clearForcedProfileSelection()`，只清空 `forcedProfileId` 并返回是否确有待生效强制，不清粘性、不递增 generation。
- API：`POST /api/primary-failover/force` 校验 body 对象、`profile_id` 为字符串或 null、`confirm === true`；字符串时强制下一次 Primary 请求并清除现有粘性（未知档案 404 `Primary profile not found.`），`null` 时只取消待生效强制；成功后 `broadcastRuntimeSnapshot(runtime)` 并返回 `{ forced_profile_id, forced_profile_name }`；共享类型新增 `PrimaryFailoverForceResult`。
- 健康页：`HealthPrimaryFailoverSection` 为每个档案首个候选（未被强制时）显示“下次强制使用”，行内确认后调用 API；待生效强制横幅提供“取消强制选择”；成功/错误反馈复用底部反馈并调用 `onRefresh`；`health.css` 将 `.health-primary-failover-forced` 改为 flex 换行布局。
- 测试：`test/primary-failover.test.ts` 新增 2 个强制/取消用例；`test/server-health-primary-failover.scenarios.ts` 新增 API 校验与强制/取消/消费场景；`test/ui-health-primary-failover.test.tsx` 新增 4 个用例（可见性、确认强制、取消强制、错误与本地取消）。

## 2026-12-29 · Claude 密钥池操作面（重置密钥健康、清除粘性会话）

在健康页“Claude 调度”区块为每把密钥提供显式操作，并新增 `POST /api/claude-scheduling/reset`。详见本地报告 `docs/2026-12-29-claude-key-pool-controls.md`。

- 状态操作：共享类型新增 `SchedulingResetScope`（`PrimaryFailoverResetScope` 与 `ClaudeSchedulingResetScope` 共用）与 `ClaudeSchedulingResetResult`；`ClaudeKeyPoolState.resetKey(config, profileId, keyId, scope)` 校验档案（`profile_id: null` 仅在无活动 Claude 档案时代表默认路由）与启用密钥存在，未知返回 null；`health` 原地清除 `transientFailures`、四个冷却/隔离截止时间、`lastResultAt`、`lastFirstTokenMs`、成功/失败与分类计数并递增 `version`、保留 `inFlight` 与粘性 pin；`stickiness` 只删除该复合键的 session pin 并返回条数。
- API：`POST /api/claude-scheduling/reset` 校验 body 对象、`profile_id` 为字符串或 null、`key_id` 非空字符串、`scope` 为 `health`/`stickiness`、`confirm === true`；未知档案/密钥返回 404 `Claude key not found.`；成功后 `broadcastRuntimeSnapshot(runtime)` 并返回 `{ profile_id, key_id, scope, health_reset, stickiness_cleared }`。
- 健康页：`HealthClaudeSchedulingSection` 在密钥有失败/冷却时显示“重置健康”、有粘性会话时显示“清除粘性会话”，行内二次确认后调用 API、显示成功/错误反馈并调用 `onRefresh`；`HealthPage` 传入 `onRefresh`；`health.css` 新增 `.health-claude-scheduling-actions` / `-confirm` / `-feedback` 样式。
- 测试：`test/claude-key-pool.test.ts` 新增 4 个 `resetKey` 用例（原地重置保留粘性与在途、清除限流/仅粘性、按密钥清除粘性计数、未知档案/密钥/默认路由边界）；`test/server-health-claude-scheduling.scenarios.ts` 新增 API 校验与操作场景；`test/ui-health-claude-scheduling.test.tsx` 新增操作可见性、确认重置/清除、取消与错误反馈用例。

## 2026-12-29 · Claude 场景路由编辑（Studio 配置页 Claude 路由）

在 Studio 配置页 Claude 作用域的“路由”页签新增“Claude 场景路由”编辑面板，把此前只能通过 PATCH/导入配置的 `claude.scene_map` 与 `long_context_bytes` 纳入草稿保存流程。详见本地报告 `docs/2026-12-29-claude-scene-editor.md`。

- 表单状态：新增 `src/ui/config/claude-scene-map.ts`（`CLAUDE_SCENE_HINTS`、`emptyClaudeSceneMap`、`normalizeClaudeSceneMap`）；`ConfigFormState` 新增 `claudeSceneMap` 与 `claudeLongContextBytes`；`emptyForm`、`formFromConfig`、`formToPatch` / `formToProfilePatch`（`claude.scene_map` 与 `long_context_bytes`）、`draftComparisonState`、`SCOPED_PROFILE_FORM_FIELDS.claude`、`IMPORT_INDEPENDENT_FIELDS` 与 `formAfterConfigWrite`（场景字段级合并 `mergeSceneMapDraft`）全部覆盖；`boundedLongContextBytes` 将空值保存为 0、取整并夹取到 0–104857600。
- 界面：新增 `src/ui/config/ClaudeSceneRoutingPanel.tsx`（六个场景行：场景标签/说明、`CustomSelect` 档案选择（跟随当前档案 / 已保存 Claude 档案 / 未知档案显示“档案不存在”）、模型覆盖输入；长上下文阈值数字输入；已指定计数 `N/6`）；`RouteConfigPanel.tsx` 在 Claude 作用域主路由字段与说明之后渲染；`config.css` 新增 `.claude-scene-routing*` 样式与 980px/600px 折叠。
- 测试：`test/ui-config-form-state.test.ts` 新增场景路由草稿回环、保存载荷、长上下文夹取与并发写入字段级合并用例；新增 `test/ui-claude-scene-routing.test.tsx`（六场景渲染、Claude/Codex 作用域、档案选择/模型/阈值交互、未知档案提示）。

## 2026-12-29 · Claude 调度状态（健康快照 claude_scheduling、健康页“Claude 调度”区块）

把 Claude 场景路由与密钥池运行态暴露到健康快照与健康页。详见本地报告 `docs/2026-12-29-claude-scheduling-health.md`。

- 共享场景：新增 `src/shared/claude-scheduling.ts`（`CLAUDE_SCENES` 顺序与 `CLAUDE_SCENE_LABELS` 中文标签），`config-defaults.ts` 改为复用并重导出 `CLAUDE_SCENES`；共享类型新增 `HealthSchedulingState`（`PrimaryFailoverCandidateState` 与 `HealthClaudeKeyState` 共用）、`HealthClaudeKey`、`HealthClaudeProfile`、`HealthClaudeScene`、`HealthClaudeScheduling` 与 `HealthResponse.claude_scheduling`。
- Claude 密钥池：`ClaudeKeyHealth` 新增 `inFlight`、`successes`、`failures`、`authFailures`、`quotaFailures`、`rateLimitFailures`、`transientFailures`、`lastResultAt`、`lastFirstTokenMs`；`reserve` 递增 `inFlight`，`recordResult` 释放并计数（成功清除分类失败计数；401/402/403/账号失败按认证/配额计数；429 计限流；3xx/408/5xx/流失败计临时；客户端取消与请求形状错误不计数）。新增只读 `snapshot(config)`：按保存的 Claude 档案（无活动档案时含 `profile_id: null` 默认路由）列出启用密钥池的派生状态、粘性会话计数（`activeSessionCounts` 不清理）、wall-clock ISO 截止时间，并按 `CLAUDE_SCENES` 解析场景配置与实际生效档案；`claudeKeyState` 派生状态优先级与 Primary 一致。
- 健康接口：`healthForConfig` 增加 `claudeKeyPool` 参数并输出 `claude_scheduling`；`createStudioSnapshot`、`server-runtime.ts`、`api-runtime-routes.ts` 透传；`server-lifecycle.ts` 将 `ClaudeKeyPoolState` 提前创建供日志裁剪与抓包清理快照复用。
- 健康页：新增 `src/ui/health/HealthClaudeSchedulingSection.tsx`（摘要 4 格：当前档案/场景绑定/密钥池/冷却或隔离；场景路由列表含长上下文阈值、生效档案、模型覆盖与“指定档案/仅改模型”标签；密钥池按档案分组显示当前档案/不轮换/策略/仅粘性保留、每把密钥的标签/优先级/状态徽标/成功失败/进行中/粘性会话/首字/最近结果/冷却截止时间/失败构成；空态与“配置 Claude 路由”跳转）；抽取 `src/ui/health/scheduling-format.ts`（状态标签/色调、截止时间与失败构成格式化，Primary 区块同步复用）；`HealthPage` 在 Primary 调度与搜索回退之间渲染；`health.css` 新增 `.health-claude-scheduling*` 样式与 920/640px 折叠。
- 测试：`test/claude-key-pool.test.ts` 新增 4 个 snapshot 用例；新增 `test/server-health-claude-scheduling.scenarios.ts`（默认负载、真实 Claude 请求后的密钥健康与不泄露密钥、保存档案与场景绑定）；新增 `test/ui-health-claude-scheduling.test.tsx`（等待/默认空态/详细场景与密钥状态/配置按钮）。

## 2026-12-29 · Primary 调度操作面（重置候选健康、清除粘性会话）

在健康页“Primary 调度”区块为候选提供显式操作，并新增 `POST /api/primary-failover/reset`。详见本地报告 `docs/2026-12-29-primary-failover-controls.md`。

- 状态操作：`PrimaryProfileHealthStore.reset(candidateId)` 原地清理成功/失败计数、分类失败、冷却/隔离/仅粘性截止时间、`lastResultAt`、`lastFirstTokenMs`、模型不兼容计数与 `modelCooldowns`，递增 `version` 并保留 `inFlight`（返回是否存在记录）；`PrimaryStickinessStore.forgetProfiles` 返回删除条数；`PrimaryFailoverState.resetCandidate(config, candidateId, scope)` 校验候选属于当前 `codexPrimaryCandidates` 并返回 `{ health_reset, stickiness_cleared }`（未知候选返回 null）。
- API：`POST /api/primary-failover/reset` 校验 body 为对象、`candidate_id` 非空字符串、`scope` 为 `health` 或 `stickiness`、`confirm === true`；未知候选 `ConfigError(..., 404)`；成功后 `broadcastRuntimeSnapshot` 并返回 `{ candidate_id, scope, health_reset, stickiness_cleared }`；共享类型新增 `PrimaryFailoverResetScope` / `PrimaryFailoverResetResult`。
- 健康页：`HealthPrimaryFailoverSection` 在候选有失败/冷却/模型冷却时显示“重置健康”，有粘性会话时显示“清除粘性会话”；点击进入行内二次确认（说明将清除的内容与粘性数量），确认后调用 API、显示成功/错误反馈并调用 `onRefresh`，错误保留确认块；`HealthPage` 传入 `onRefresh`；`health.css` 新增 `.health-primary-failover-actions` / `-confirm` / `-feedback` 样式。
- 测试：`test/primary-failover.test.ts` 新增 `resetCandidate` 用例（原地清理保留粘性与在途、仅清除指定候选粘性并计数、未知候选 null）；`test/server-health-primary-failover.scenarios.ts` 新增 API 校验、健康重置与粘性清除场景；`test/ui-health-primary-failover.test.tsx` 新增操作可见性、确认重置/清除、取消与错误反馈用例。

## 2026-12-29 · Primary 调度状态（健康页区块、只读健康快照）

把 Primary 故障转移的调度状态暴露到健康快照与健康页，便于判断当前模式、候选健康、冷却与粘性负载。详见本地报告 `docs/2026-12-29-primary-failover-health.md`。

- 快照：`PrimaryFailoverState.snapshot(config)`（只读，不对账候选、不递增代次、不清理强制选择；把 elapsed 时钟的截止时间换算为 wall-clock ISO）返回 `PrimaryFailoverHealth`（`mode` auto/fixed/pinned、`auto_schedule`、`forced_profile_id` / `forced_profile_name`、候选列表含 `profile_id` / `profile_name` / `name` / `key_id` / `key_label` / `active` / `rotation_opt_out` / `key_priority` / `order` / 派生 `state` / `in_flight` / `sticky_sessions` / 分类失败计数 / 截止时间 / `last_result_at` / `last_first_token_ms` / `model_cooldowns`）；`PrimaryStickinessStore.activeCounts(now)` 统计未过期绑定（不清理）。
- 类型与健康接口：`src/shared/types.ts` 新增 `PrimaryFailoverMode` / `PrimaryFailoverCandidateState` / `PrimaryFailoverModelCooldown` / `PrimaryFailoverCandidateHealth` / `PrimaryFailoverHealth` 与 `HealthResponse.primary_failover`；`healthForConfig` 增加 `primaryFailover` 参数并输出 `primary_failover`；`createStudioSnapshot`、`server-runtime.ts`、`api-runtime-routes.ts`、`server-lifecycle.ts` 透传（`PrimaryFailoverState` 在生命周期中提前创建，供日志裁剪与抓包清理快照复用）。
- 健康页：新增 `HealthPrimaryFailoverSection.tsx`（摘要 4 格：调度模式/候选/可接新流量/冷却或隔离；强制选择提示；候选列表含当前档案/不轮换标签、状态徽标（正常/仅粘性会话/限流冷却/临时冷却/已隔离）、成功失败/进行中/粘性会话/优先级/首字/最近结果、冷却截止时间、模型冷却、失败构成；空候选提示；“配置档案与路由”跳到配置页 routes 页签）；`HealthPage` 在“存储与客户端”与“搜索回退”之间渲染并接线；`health.css` 新增 `.health-primary-failover*`、`.health-runtime-badge.is-warn` 及窄屏折叠。
- 测试：`test/primary-failover.test.ts` 新增 snapshot 用例（健康默认/隔离与截止时间/限流与仅粘性区/模型冷却与 fixed/rotation_opt_out/强制模式只读）；新增 `test/server-health-primary-failover.scenarios.ts`（空候选、保存/应用档案后的 pinned→auto 与成功计数）与 `test/ui-health-primary-failover.test.tsx`。

## 2026-12-28 · 搜索回退运行态（健康页卡片、环境变量就绪检查、能力记忆管理）

把搜索回退的运行态补齐到可观测、可操作：健康快照新增 `search_fallback`，能力记忆保存可读元数据并可在健康页查看与清除，配置页为端点显示环境变量就绪徽标。详见本地报告 `docs/2026-12-28-search-fallback-runtime.md`。

- 能力记忆：`src/server/web-search-capabilities.ts` 新增 `WebSearchScopeDescriptor` / `RememberedWebSearchScope` / `RememberedWebSearchSummary`；`web_search_capabilities` 表新增可空列 `route`、`protocol`、`tool_type`、`model`、`host`（构造时按 `PRAGMA table_info` 幂等 `ALTER TABLE`，旧行保持 null）；`rememberUnsupported(scopeHash, scope?)` 写入元数据（省略 scope 时用 `COALESCE` 保留旧值）；新增 `remembered(limit)` 摘要与 `clearRemembered()`（清空持久记忆与进程内 supported 缓存，返回删除条数）。`sendWithWebSearch` 上下文新增 `scope` 描述，Codex / Claude 两个调用方传入通道、上游协议、工具类型、目标模型与上游 Host。
- 健康快照：`HealthResponse.search_fallback`（`configured`、`on_error`、`max_searches`、`endpoints`（`provider`、`url`、`tool_name`、`authorization_env`、`authorization_configured` 布尔或 null）与 `remembered_unsupported`（`count`、`latest_observed_at`、最近 10 条元数据；不含 scope 指纹））；`health.ts:searchFallbackHealth` 从配置、`process.env` 存在性（仅布尔）与 `logger.webSearchCapabilities.remembered(10)` 构建。
- API：`GET /api/config/env-presence?names=A,B`（最多 16 个合法环境变量名，返回布尔映射，非法名/超量 400）；`POST /api/search-fallback/memory/clear`（需 `{confirm:true}`，否则 400 `Search fallback memory clear requires confirm: true.`；返回 `{cleared}` 并广播运行时快照）。
- 共享标签：新增 `src/shared/web-search-fallback.ts`（`WEB_SEARCH_FALLBACK_TRIGGER_LABELS` / `webSearchFallbackTriggerLabel`），配置页摘要与健康页共用。
- 健康页：新增 `HealthSearchFallbackSection.tsx`（“搜索回退”区块：状态/触发策略/单次搜索上限/已记忆连接数摘要，MySearch 与 Tavily 端点卡片（配置状态、URL、工具名、环境变量名与“环境变量已设置 / 未设置”徽标），已记忆不支持连接列表（通道、协议、模型、工具、Host、时间，旧记录显示“旧记录 / 未知协议”），二次确认“清除能力记忆”与成功/错误反馈，以及“编辑搜索回退配置”跳转到 `/config/search`）；`HealthPage` 在“存储与客户端”与检查清单之间渲染，`StudioPageOutlet` 接线；`health.css` 新增 `.health-search-fallback*` 样式与窄屏折叠。
- 配置页：`SearchFallbackPanel` 为已启用的端点显示环境变量就绪徽标（已设置 / 未设置 / 变量名无效），按草稿中合法变量名去重请求 `/api/config/env-presence`（请求失败静默不影响保存）；`config.css` 新增 `.search-fallback-field-head` / `.search-fallback-env-badge` 样式；底部说明补充健康页入口。
- 回归测试：`test/web-search-capabilities.test.ts`（元数据读写与旧库迁移、上限截断、清除持久与进程内证据）、新增 `test/server-search-fallback-ops.scenarios.ts`（健康 payload、env-presence 布尔/400、记忆列表与确认清除、无令牌/指纹泄漏）、`test/server-web-search.scenarios.ts`（原生不支持记忆后健康页元数据含通道/协议/工具/模型/Host）、新增 `test/ui-health-search-fallback.test.tsx`（等待态、禁用默认、启用与就绪徽标/记忆列表、编辑入口、确认清除与刷新）、`test/ui-search-fallback-panel.test.tsx`（环境变量徽标与非法名）。
- 文档：`README.md`（`web_search_fallback` 运行态、健康页与配置页徽标、`GET /api/health` 的 `search_fallback`、`GET /api/config/env-presence`、`POST /api/search-fallback/memory/clear`）、`llmdoc/reference/config-and-admin-api.md`、`llmdoc/reference/logging-and-studio.md`、`llmdoc/architecture/request-routing-and-proxy.md`、`llmdoc/overview/project-overview.md`、`llmdoc/index.md`。
- 验证：本地 `lint:style`、`typecheck:strict`、`git diff --check` 通过；针对性 13 文件 295 项通过；本地全量 `npx vitest run`（`/tmp/compactgate-r40-local-vitest.log`）528/528 文件通过（7,380 通过 / 1 跳过，`TEST_EXIT:0`）。隔离副本 `/tmp/compactgate-r40-check-20261228233753` 的 `npm run check`（`/tmp/compactgate-r40-check2.log`，单独运行）：528/528 文件（7,380 通过 / 1 跳过），`npm run build` built in 698ms，`CHECK_EXIT:0`（首次运行 `/tmp/compactgate-r40-check.log` 在 `test/server-logs.scenarios.ts` 命中既有抓包文件写入竞态 `Unexpected end of JSON input`，该文件单独复跑 3/3 次 24/24 通过）。隔离合成预览 `http://127.0.0.1:58660`（`/tmp/sfr_preview.mjs`，合成配置含 `web_search_fallback`（`on_error: search_failure`、`max_searches: 6`、MySearch 环境变量已设置 / Tavily 未设置），13 条合成日志与 2 条合成能力记忆）：API 核对 `search_fallback`（不泄漏令牌值与 scope 指纹）、`env-presence`（true/false、非法名 400）、`memory/clear` 缺 confirm 400；浏览器核对 `/health` 搜索回退区（已启用 / 原生失败也回退 / 每请求 6 / 2 个连接、MySearch 环境变量已设置、Tavily 环境变量未设置、2 条记忆列表）→ 点击“清除能力记忆”出现确认 → 确认后反馈“已清除 2 条能力记忆，下次原生搜索会重新探测。”、刷新为 0 个连接与空态、数据库能力记忆 0 行且 13 条日志保留 → 点击“编辑搜索回退配置”跳转 `/config/search` 并显示端点环境变量徽标（已设置 / 未设置）；390×844 健康页与配置页均无横向溢出、单列折叠；控制台 0 错误 0 警告；截图 `.playwright-mcp/r40-health-search-fallback.png`、`r40-health-search-fallback-mobile.png`、`r40-config-env-badges.png`。根服务保护：本会话未写入根 `dist/`、未修改根 `compactgate.json`、未向 7865 发信号；基线核对时根服务已由外部在 23:29 重建重启（PID 25048，`dist/server/main.js` 23:29:10，含第 39 轮搜索回退页签，不含本轮；`/api/health` 200，`web_search_fallback` 缺失）。

## 2026-12-28 · 搜索回退配置页签（Studio 编辑 `web_search_fallback`、`null` 关闭语义）

把 `web_search_fallback` 从仅能手写 JSON / PATCH API 升级为 Studio 配置页的一等页签（`/config/search`），并补齐 `PATCH /api/config` 的 `null` 移除语义。详见本地报告 `docs/2026-12-28-search-fallback-config.md`。

- 配置合同：`src/server/config-runtime.ts` 新增 `mergeWebSearchFallbackPatch`：`web_search_fallback: null` 移除整块配置（`mergeRuntimeConfig` 不写该键，PublicConfig 省略，磁盘无该键），省略字段仍保留原值，数组/错误标量/非法 `on_error`/越界 `max_searches` 继续 400；导入预览 `validateImportCandidateShape` 接受 `null` 视为关闭，其余非法类型仍拒绝。
- 表单状态：`src/ui/config/types.ts` 新增 `WebSearchFallbackFormState` / `WebSearchFallbackEndpointFormState` 与 `ConfigFormState.webSearchFallback`；`config-form-state.ts` 负责默认值、`formFromConfig`（两个 URL 均空视为未启用）、`formToPatch`（关闭发送 `null`；启用但无 URL 抛中文错误；工具名留空回退 `search` / `tavily_search`；`max_searches` 夹到 1–16，空框省略）、`draftComparisonState` 归一化、`changedConfigAreas` 报告“搜索回退”、`IMPORT_INDEPENDENT_FIELDS` 加入 `webSearchFallback`（导入后不触发连接冲突）。
- 配置页：`config-tabs.ts` 新增“搜索回退”页签（位于“模型”与“日志存储”之间，路径 `/config/search`）；`ConfigPage` 不显示客户端切换、等待配置提示覆盖该页签；新增 `SearchFallbackPanel.tsx`（启用开关、触发策略下拉与说明、单次请求 MCP 搜索上限、MySearch / Tavily 端点卡片（URL / 授权环境变量 / 工具名）、草稿摘要（未启用时策略/端点/上限显示 `—`）、缺 URL 警示、令牌只存环境变量名说明与“查看搜索回退日志”按钮）；`config.css` 新增 `.search-fallback-*` 样式，`responsive.css` 窄屏折叠单列。
- 日志联动：`useStudioPageModels` 抽出共享 `resetLogFilters` 并新增 `onSearchRecoveryLogs`（清空其他筛选并写入 `searchRecoveryFilter: "any"`），`StudioPageOutlet` 接到 `ConfigPage.onOpenSearchRecoveryLogs` 后导航到日志页。
- 回归测试：`test/web-search-config.test.ts`（`null` 移除、公开配置省略、重载保持缺失、再次启用默认值；malformed 列表移除 `null`）、`test/ui-config-form-state.test.ts`（round-trip、禁用移除、缺 URL 错误、上限夹取/省略、导入不触发连接冲突）、`test/ui-config-import-validation.test.ts`（预览与导入 `null`）、新增 `test/ui-search-fallback-panel.test.tsx`（禁用锁定与摘要 `—`、启用摘要与警示、交互编辑与日志入口）、`test/ui-config-page.test.tsx` 与 `test/ui-initial-config-draft.test.tsx`（页签数取 `CONFIG_TABS.length`、搜索页不显示客户端切换）、`test/ui-routing.test.ts`（`/config/search` 与六页签）、`test/ui-command-palette.test.tsx`（“前往配置·搜索回退”）、`test/ui-drilldown-route.test.tsx`（`onSearchRecoveryLogs`）。
- 文档：`README.md`（`web_search_fallback` 的 Studio 页签与 `null` 语义、六个配置页签、搜索回退页签说明）、`llmdoc/reference/config-and-admin-api.md`、`llmdoc/reference/logging-and-studio.md`、`llmdoc/overview/project-overview.md`、`llmdoc/index.md`。
- 验证：本地 `lint:style`、`typecheck:strict`、`git diff --check` 通过；针对性 9 文件 / 105 项通过；全量 `npx vitest run`（`/tmp/compactgate-r39-local-vitest-final2.log`，单独运行）526/526 文件通过（7,368 通过 / 1 跳过，`TEST_EXIT:0`）。隔离副本 `/tmp/compactgate-r39-check-20261228230504` 的完整 `npm run check`（`/tmp/compactgate-r39-check-final2.log`，单独运行）：check:diff / lint:style / typecheck:strict 通过，526/526 文件（7,368 通过 / 1 跳过），`npm run build` built in 676ms，`CHECK_EXIT:0`（此前与本地全量并行重跑时命中既有负载敏感用例 `codex-version-async` / `isolated-e2e` / `logger-incremental-reclaim`，顺序单独重跑均通过）。隔离合成预览：`http://127.0.0.1:53871` 验证 API（初始缺失；PATCH 设置写入公开配置与磁盘；PATCH `null` 移除；凭据 URL / 非法 `on_error` / `max_searches=17` / 数组 / 标量 400；导入 `null` 200 且无回退块）与浏览器（`/config/search` 未启用禁用态与 `—` 摘要；启用缺 URL 警示与中文保存错误；填写策略 `search_failure` / 上限 6 / 留空工具名保存后回填 `search` 且磁盘一致；刷新回填干净；带 query 的 URL 保存 400 并显示服务端文案；关闭保存移除配置块并重置草稿；日志入口到 `#logs?search_recovery=any` 显示 chip 与 10 行；390×844 无横向溢出、端点单列）；`http://127.0.0.1:55125`（最终构建：`always` / `max_searches: 10` / 仅 MySearch 保存与关闭移除、日志入口、控制台 0 错误 0 警告、390×844 无溢出）。根服务保护：本会话未写入根 `dist/`、未修改根 `compactgate.json`、未向 7865 发信号；基线核对时根服务已由外部在 22:53 重建重启（PID 58393，`dist/server/main.js` 22:53:29，含 `search_recovery`，`/api/health` 200，`web_search_fallback: null`），不含本轮。

## 2026-12-28 · 修复总览页堆叠隐藏（桌面工作区卡片被压扁）

按用户反馈“总览页面出现堆叠隐藏现象”修复 `src/ui/styles/app/responsive.css` 桌面工作区块（`@media (min-width: 981px) and (min-height: 700px)`）：此前 `.page-appear > .dashboard-page` 固定 `height: 100%`，`.dashboard-page > .card { flex: 1; min-height: 120px; }` 在内容总高超过视口时把“最近错误”和“最近请求”两张卡片压到 120px；`.dashboard-request-table > .log-table-body { min-height: 0; max-height: none; }` 随之收缩到约 25px（scrollHeight ≈ 397px），最近请求的行被堆叠隐藏在极小的内部滚动区里，多条错误也会溢出卡片被下一张卡片遮住。现改为 `.page-appear > .dashboard-page { flex: 1 0 auto; height: auto; min-height: 0; }` 与 `.dashboard-page > .card { flex: 0 0 auto; min-height: 0; }`：卡片按内容自然定高，内容超过一屏时由 `.main-content` 滚动，最近请求 8 行完整显示。同步更新 `README.md`（总览页布局说明）与 `llmdoc/reference/logging-and-studio.md`（响应式说明）；验证见本地报告 `docs/2026-12-28-overview-layout-fix.md`。根服务仍为外部在 22:07 重建的 PID 85513（`dist/` 22:07:08/09，对应 `193519b`，不含 `85ac82e` 与本修复），本会话未写入根 `dist/` 或根配置、未向 7865 发信号。

## 2026-12-28 · 搜索回退可观测性（统计 `search_recovery`、日志筛选、详情区块、仪表盘面板与下钻）

把 `web_search_recovery` 从仅存在于日志字段/诊断摘要扩展为可筛选、可聚合、可下钻的观测面，保持既有行为与日志 API 兼容。详见本地报告 `docs/2026-12-28-web-search-observability.md`。

- 共享词汇：新增 `src/shared/web-search-recovery.ts`（`WEB_SEARCH_RECOVERY_REASON_LABELS` / `OUTCOME_LABELS` / `PROVIDER_LABELS`、`LOG_SEARCH_RECOVERY_FILTERS`、`isWebSearchRecoveryReason` / `isWebSearchRecoveryOutcome` / `isLogSearchRecoveryFilter`、`webSearchRecoveryReasonLabel` / `webSearchRecoveryOutcomeLabel` / `logSearchRecoveryFilterLabel`、`matchesWebSearchRecovery`）；`src/shared/types.ts` 抽出 `WebSearchRecoveryReason` / `WebSearchRecoveryOutcome` / `LogSearchRecoveryFilter` 并新增 `LogSearchRecoveryStats`，`LogStatsSnapshot` 新增 `search_recovery`（`LogUsageStatsSnapshot` 的 `Omit` 排除）。
- 日志 API：`GET /api/logs/recent?search_recovery=` 接受 `any | success | failed | unsupported | remembered | wire_format | native_error | always`，其它取值或空值返回 400 `Log search_recovery must be any, success, failed, unsupported, remembered, wire_format, native_error or always.`。`logger-helpers.ts` 新增 `LOG_WEB_SEARCH_RECOVERY_REASON_SQL` / `OUTCOME_SQL` / `VALID_SQL`（`json_valid` + `json_type = 'object'` 守卫的 `json_extract`），所有分支都要求记录原因与结果都在已知集合内，畸形 JSON、非对象或未知值不命中任何取值；接入 `buildWhereClause`、`readFilteredFacets`、`logger.ts:pageAsync` worker 分流条件与 `LogPageOptions.searchRecovery`；`readWebSearchRecovery` 复用共享守卫。
- 统计：`logger-analytics.ts:readSearchRecoveryStats` 聚合 `request_logs` 中有效回退记录（遵守 `route` 筛选、忽略畸形/未知记录、`providers` 取数组最后一项为最终提供方），完整视图返回 `search_recovery: { requests, success_requests, failed_requests, running_requests, searches, reasons: [{ reason, requests, failed_requests, searches }], providers: [{ provider, requests }] }`（原因按请求数降序、同数按名称；提供方降序）。
- 日志页：筛选区新增“搜索回退”下拉（全部搜索回退 / 已回退 / 回退成功 / 回退失败 / 原生不支持 / 已记忆不支持 / 跨协议 / 原生失败 / 始终 MCP），进入摘要、chip“搜索回退：… ×”、清除筛选、保存视图（sanitize + 摘要）、复制筛选链接、导出 JSON `filters`、`#logs?search_recovery=…` 深链、样本概览范围行与实时合并匹配（`mergeLiveLogPage` / `replayLiveLogEvents` / `logEntryMatchesFilter` 新增末尾 `searchRecoveryFilter` 参数，`fetchLogPage` 新增 `searchRecovery`）。
- 日志详情：决策时间线下方新增“搜索回退”区块（触发原因、回退结果、原生状态、MCP 提供方、MCP 搜索次数、模型轮次、原生错误摘要）与“筛同回退原因”按钮（`onFilterSearchRecovery` 写入筛选并同步 `#logs?search_recovery=…`），移动端卡片透传。
- 仪表盘：`AnalyticsShared.tsx` 新增 `AnalyticsSearchRecovery`（回退请求 / 成功 / 失败 / MCP 搜索 / 最终提供方汇总 + 按原因分布，失败原因砖红条，无记录空态），`AnalyticsDashboardPage` 在“结果分布 / 最慢请求”与“错误摘要”之间新增“搜索回退”面板（有记录时提供“查看全部回退日志”）；`StudioPageOutlet.LogDrilldownTarget` / `AnalyticsDashboardPage.onOpenLogs` 新增 `searchRecovery`，`useStudioPageModels.onLogDrilldown` 写入并在其它重置入口清空；`dashboard.css` 新增 `.analytics-search-recovery` / `.analytics-search-recovery-summary` 样式。
- 回归测试：`test/log-stats-reader.test.ts`（聚合、route 筛选、畸形/未知记录忽略、usage 排除）、`test/log-page-reader.test.ts`（worker 路径筛选与组合）、`test/server-logs.scenarios.ts`（HTTP 筛选、分面、400）、`test/server-log-analytics.scenarios.ts`（HTTP 统计与 usage 排除）、`test/logger-analytics.test.ts`（usage Omit）；新增 `test/ui-log-search-recovery-filter.test.tsx`（实时匹配、下拉/chip、请求参数与回放、详情区块与筛同原因），扩展 `test/ui-log-filter-url.test.tsx`、`test/ui-log-views.test.tsx`、`test/ui-drilldown-route.test.tsx`、`test/ui-analytics-breakdowns.test.tsx` 与 6 个快照 fixture 补 `search_recovery`。顺带修复 `test/log-stats-reader.test.ts` 既有毫秒边界竞态（`now` 行与 `generatedAt` 同毫秒落在五分开区间外，HEAD 复现 2/3 失败；改为 1 秒前并加注释）。
- 文档：`README.md`（日志 `search_recovery` 参数与统计 `search_recovery` 字段、日志页“搜索回退”筛选、详情区块、仪表盘面板）、`llmdoc/reference/logging-and-studio.md`、`llmdoc/architecture/request-routing-and-proxy.md`、`llmdoc/overview/project-overview.md`、`llmdoc/index.md`。
- 验证：本地 `lint:style`、`typecheck:strict` 通过；针对性后端 5 文件 / 101 项、新增与扩展 UI 5 文件 / 49 项、全部 `test/ui-*` 118 文件 / 962 项通过；全量 `npx vitest run`（`/tmp/compactgate-wso-local-vitest.log`）525/525 文件通过（7,360 通过 / 1 跳过）。隔离副本 `/tmp/compactgate-wso-check-20261228222306` 的 `npm run check`：`check:diff`、`lint:style`、`typecheck:strict` 通过；测试 524/525 文件通过（7,359 通过 / 1 跳过），唯一失败为既有负载敏感用例 `test/logger-incremental-reclaim.test.ts > reclaims inline body holes without deleting metadata, body bytes=4000` 5 秒超时，单独复跑 8/8 通过（1.04s）；随后单独 `npm run build` 通过（built in 754ms）。隔离合成预览 `http://127.0.0.1:55517`（`/tmp/wso_preview.mjs` + `/tmp/wso_seed.mjs`，13 条合成记录含 10 条有效回退、1 条畸形 JSON、1 条未知原因）验证：`/api/logs/stats` 返回 `search_recovery = { requests: 10, success_requests: 8, failed_requests: 1, running_requests: 1, searches: 10, reasons: [native_error 3（failed 1、searches 4）, unsupported 3, remembered 2, always 1, wire_format 1], providers: [mysearch 5, tavily 4] }`，`route=claude` 为 9 / 7 / 1 / 1 / 9，`view=usage` 不含 `search_recovery`；`/api/logs/recent?search_recovery=any|success|failed|unsupported|remembered|wire_format|native_error|always` 分别返回 10 / 8 / 1 / 3 / 2 / 1 / 3 / 1 条，`unknown`、空值与 `any2` 返回 400 与校验文案，`wso-3` 行带完整 `web_search_recovery`；仪表盘“搜索回退”面板显示汇总与 5 个原因（原生失败砖红条、`失败 1 · MCP 搜索 4`）与“查看全部回退日志”，点击“原生失败”下钻到 `#logs?search_recovery=native_error&from=…&to=…&tz=Asia/Shanghai`（3 行、chip“搜索回退：原生失败 ×”、下拉“搜索回退：原生失败”），展开 `wso-3` 显示“搜索回退”区块 7 个字段（触发原因 原生失败、回退结果 回退失败、原生状态 502、MCP 提供方 MySearch → Tavily、MCP 搜索次数 2、模型轮次 3、原生错误摘要）并带“筛同回退原因”；清除筛选后 13 行，选择“已回退”得 10 行（排除畸形/未知/无回退）；展开 `wso-6` 点“筛同回退原因”得到 `#logs?search_recovery=always&open=wso-6`、1 行、chip“搜索回退：始终 MCP ×”；样本概览范围行显示“搜索回退：始终 MCP”；控制台 0 错误 0 警告；截图 `.playwright-mcp/page-2026-12-28T14-26-54-950Z.png`（仪表盘面板）、`page-2026-12-28T14-27-20-355Z.png`（日志筛选与详情）。根服务保护：本轮未写入根 `dist/` 或根配置、未向 7865 发信号。验证期间（22:07）根服务由外部重建并重启（PID 30875 → 85513，`dist/` 22:07:08/09，对应已提交的 `193519b`，不含本轮 `search_recovery`），`/api/health` 200，`web_search_fallback: null`。

## 2026-12-28 · 原生搜索失败自动替换为 MCP（`web_search_fallback.on_error` / `max_searches`）

按用户“如果 search 报错就由本项目自动替换 search”的要求，在既有 `web_search_fallback`（仅明确“不支持 web_search”错误触发）上做 A + B：A 为配置启用 mysearch / tavily；B 为策略与上限扩展。默认策略与既有行为、配置格式、日志读取保持兼容。详见本地报告 `docs/2026-12-28-web-search-fallback-policy.md`。

- 配置合同：`src/shared/types.ts` 新增 `WebSearchFallbackTrigger = "unsupported" | "search_failure" | "always"`，`WebSearchFallbackConfig` 新增可选 `on_error`（默认 `unsupported`）与 `max_searches`（1–16 整数，默认 4）；`src/server/config-runtime.ts:mergeWebSearchFallback` 校验并物化默认值，非法值抛 `ConfigError`（`web_search_fallback.on_error must be unsupported, search_failure or always.` / `web_search_fallback.max_searches must be an integer between 1 and 16.`），局部 PATCH 省略字段保留原值。
- 回退策略（`src/server/web-search-fallback.ts:sendWithWebSearch`）：`unsupported` 保持原行为；`search_failure` 对除 401/402/403/429 外的 HTTP 错误（`NON_SEARCH_FALLBACK_STATUSES` / `nativeFailureEligible`）、非 `client_cancel` 的 `UpstreamRequestError` 连接失败（且客户端未断开）与输出前 SSE 错误回退到 MCP，原因 `native_error` 且不调用 `rememberUnsupported`（下次仍先探测原生）；`always` 跳过原生探测与记忆（原因 `always`、`native_status: null`、不占用能力探测槽）。客户端显式强制搜索工具（`tool_choice` 指向搜索）时，内部首轮必须返回内部搜索调用，否则 `ProtocolConversionError("Search fallback upstream ignored the forced search tool.", 502)` 且不调用 MCP。搜索上限改为 `searchLimit(tool, config.max_searches ?? 4)` = `min(max_uses, max_searches)`，跨协议 `prepareCrossProtocolSearch` 同样受限。
- 流内错误延迟：`src/server/upstream-client-shared.ts` 新增 `BufferedUpstreamOptions.deferAnySearchStreamErrors` 与 `BufferedUpstreamResult.deferredSearchError`；`src/server/upstream-client-buffered.ts` 的前缀门分类新增 `"search_error"`（仅在 `search_failure` 打开该选项时对未分类错误生效；默认策略未知流错误仍直接透传）。`releaseProbe` 的成功条件排除 `deferredSearchError`。
- 日志：`WebSearchRecoveryLog.reason` 扩展为 `unsupported | remembered | wire_format | native_error | always`，新增可选 `native_error`（触发原因来自原生失败时的截断摘要，trim 后 ≤240 字符；来源依次为 `errorSummary`、`streamSummary.errorSummary`、`clientStreamSummary.errorSummary`、抛出错误 message）；`src/server/logger-helpers.ts:readWebSearchRecovery` 兼容新 reason 并校验 `native_error`，畸形值整体返回 `null`。
- 回归测试：`test/server-web-search.scenarios.ts` 新增两种客户端下的 `search_failure` 502 回退且不记忆（两次请求都探测原生、`native_error` 含 502）、`search_failure` 输出前 SSE 错误回退（`native_status: 200`、摘要含 `all upstream models failed`）、`search_failure` 不替换 401、默认策略保留 502 原生错误、`always` 零原生请求、强制 `tool_choice` 被忽略失败（107 项通过）；`max_searches` 截断（配置 2 / `max_uses` 8 → 2 次搜索、`outcome: failed`、`exceeded the requested search limit`）与较小 `max_uses` 优先（配置 8 / `max_uses` 1 → 1 次）。`test/web-search-config.test.ts` 新增默认值 / PATCH 合并 / 6 组非法 `on_error` 与 `max_searches`；`test/web-search-logging.test.ts` 新增 `native_error` / `always` 保留与 3 组畸形 `native_error` 拒绝。
- 文档：`README.md` `web_search_fallback`（`on_error` / `max_searches` 语义、示例字段、强制 `tool_choice` 502、`web_search_recovery` 新原因与 `native_error`）、`llmdoc/reference/config-and-admin-api.md`、`llmdoc/reference/logging-and-studio.md`、`llmdoc/architecture/request-routing-and-proxy.md`、`llmdoc/overview/project-overview.md`、`llmdoc/index.md`。
- 验证：本地 `lint:style`、`typecheck:strict` 通过；针对性 6 文件 / 250 项通过；全量 `npx vitest run`（`/tmp/compactgate-websearch-local-vitest.log`）521/524 文件通过（7,345 通过 / 1 跳过），3 个失败均为既有负载敏感用例（`test/isolated-e2e.test.ts` 130s 超时、`test/logger-incremental-reclaim.test.ts` 两个 5s 超时、`test/codex-version-async.test.ts` 574ms 超过 400ms 断言），后两文件单独复跑 16/16 通过，`isolated-e2e.test.ts` 单独复跑 3/3 通过（33.31s）。隔离副本 `/tmp/compactgate-websearch-check-20261228215849`（`rsync -a` 排除运行文件与 `--exclude '/dist'`）`npm run check`：`check:diff`、`lint:style`、`typecheck:strict` 通过，测试 523/524 文件通过（7,348 通过 / 1 跳过），唯一失败 `test/isolated-e2e.test.ts`（并发负载下 `node scripts/isolated-e2e.mjs` 120s 超时）单独复跑 3/3 通过（27.31s）；随后单独 `npm run build` 通过（built in 860ms）。隔离合成端到端（`/tmp/ws_e2e.mjs`，`/tmp/compactgate-ws-e2e.log`，隔离实例 `http://127.0.0.1:51353`，合成 Anthropic 上游 + 合成 MCP，`/api/config` 默认值）20/20 通过：`unsupported` 首次 400 后回退（3 上游请求 = 1 原生 + 2 内部、1 次 MCP、`x-compactgate-search: mysearch`、`native_error` 含原始 wire-format 文案）、同作用域第二次 `remembered` 不再探测原生、PATCH `on_error` 保留端点与 `max_searches`、`search_failure` 下 502 / socket reset（`socket hang up`、`native_status: null`）/ 输出前 SSE 错误（`native_status: 200`、`all upstream models failed (api_error)`）均以 `native_error` 回退且不记忆（502 第二次仍探测原生）、401 原样返回且零 MCP、强制 `tool_choice` 被忽略返回 400 且零 MCP、`max_searches: 2` 截断为 2 次搜索后失败、`always` 零原生请求（原因 `always`）。真实 MCP 探测：`http://192.168.31.122:18000/mcp`（mysearch）当时 `ECONNREFUSED`，`192.168.31.122:8787`（tavily）TCP 可连，未读取其令牌。根服务本轮期间由外部在 21:32 重建并重启（PID 39651 → 30875，`dist/` 21:32:12/13，为已提交 `4d9f1a9` 构建，不含本轮 `max_searches`），本会话未写入根 `dist/`、未向 7865 发信号、未改根配置（`web_search_fallback: null`）；新功能尚未部署。

## 2026-12-28 · 设计深化第三十七轮：按通道查看统计（统计 API route 筛选、仪表盘与用量页通道筛选、下钻带通道）

在 f046dd4 基础上继续按用户“设计可以比现在优秀 100 倍，大刀阔斧调整，不限前后端”的授权深化，保持既有行为、配置格式与管理 API 兼容。详见本地报告 `docs/2026-12-28-studio-2-round37.md`。

- 后端统计 API：`LogStatsSnapshot.range` 新增可选 `route?: RouteKind`；`logger-analytics.ts` 新增 `StatsRouteFilter` / `statsRouteFilter(route)` 与 `analyticsRowsSql(filterSql)`，把 `AND route = ?` 应用到 `readStatsSnapshot` 的 UNION 投影、`readPercentiles`、`readPartitionedPercentiles`、`readTrendPercentiles`（日历参数仍先绑定）、四个 `readSlowest*`、`readSummaryMetric`（含 `readOverview` 的 1 分钟 / 5 分钟 / 今日 / 保留累计）、`readUsageSummary` 默认指标与 `readPreviousPeriod` / `readPreviousUsagePeriod`；`retained_range` 保持全局 MIN/MAX，`range` 回显 `route`；`GET /api/logs/stats` 解析并校验 `route`（仅 `primary` / `compact` / `claude`，`all`、空值或未知值返回 400 `logs stats route must be primary, compact or claude.`）。
- 前端数据层：`analytics-data.ts` 新增 `AnalyticsRouteFilter = "all" | RouteKind`，`fetchLogStats` 末尾新增 `route` 参数（仅设置时带 `route=`），`useLogStats` 选项与快照缓存 key 纳入 `route`（切换通道即重新请求并保留旧数据直到新结果到达）。
- 仪表盘与用量页：`AnalyticsShared.tsx` 导出共享 `ROUTE_FILTER_OPTIONS`（全部通道 / 普通 / 压缩 / Claude）；`AnalyticsPreferences` / `UsagePreferences` 新增 `routeFilter`（默认 `"all"`）；仪表盘页头下方新增 `.analytics-filter-bar`“通道”分段筛选（`aria-label="通道筛选"`）与“仅统计 {通道} 通道 · 下钻日志自动带上通道筛选”提示，并在“历史范围”“近 5 分钟”标题追加通道后缀；用量页筛选栏新增“通道”字段（`.usage-route-field`），`matchesSelectedRange` 与时段分页 key 纳入通道（切换后旧快照显示上次统计提示并禁用 CSV 导出直到加载成功）。
- 深链与下钻：`analytics-url.ts` 在 `#analytics?…` / `#usage?…` 读写 `route`（默认不写入、非法忽略，仅 `route` 也视为有效用量偏好）；`LogDrilldownTarget` / `onOpenLogs` 新增 `route?: RouteKind`，`useStudioPageModels.onLogDrilldown` 把 `route` 写入 `logFeed.setRouteFilter(route ?? "all")`，统计下钻与“查看该统计范围日志”自动带上 `#logs?route=…` 通道筛选。
- 样式：`dashboard.css` 新增 `.analytics-filter-bar` / `.analytics-filter-field` / `.analytics-filter-hint` 与 `.usage-route-field`，`.usage-filter-bar` 网格扩为三列；`responsive.css` 桌面弹性布局取消筛选栏外边距、窄屏折叠单列并同步 `.usage-route-field`。
- 回归测试：`test/log-stats-reader.test.ts` 新增按通道聚合用例（summary / by_route / trend / by_model 生成速度分位 / by_endpoint / by_status / 分位样本 / 最慢列表 / previous / overview / retained_range 全局 / usage 视图 / compact 通道）；`test/server-log-analytics.scenarios.ts` 新增 HTTP 路由筛选与 400 校验（`route=unknown|""|all`）；`test/ui-analytics-url.test.tsx` 新增 analytics / usage 通道深链往返；`test/ui-analytics.test.ts` 新增 `fetchLogStats` route 查询参数用例；`test/ui-stats-lifecycle.test.tsx` 新增 route 请求与快照分键用例；新增 `test/ui-analytics-route-filter.test.tsx`（仪表盘与用量页筛选交互、标题提示、过期提示与导出禁用、下钻带通道）与 `test/ui-drilldown-route.test.tsx`（`onLogDrilldown` 通道写入与重置）。
- 验证：本地 `lint:style`（Style drift check passed）、`typecheck:strict` 通过；针对性后端 3 文件 / 50 项、前端 7 文件 / 111 项、新增 5 文件 / 93 项与 `test/ui-*` 117 文件 / 955 项通过；全量 `npx vitest run`（`/tmp/compactgate-r37-local-vitest.log`）522/524 文件通过（7,321 通过 / 1 跳过），2 个失败均为既有负载敏感用例（`test/logger-incremental-reclaim.test.ts > reclaims inline body holes without deleting metadata, body bytes=4000` 5 秒超时、`test/server-startup-cleanup.test.ts > cleans the detached probe before exit, bind fails=true` 3.3 秒），两文件单独重跑 10/10 通过，本轮未修改这两个文件。隔离副本完整 `npm run check`（`/tmp/compactgate-r37-check-20261228212320`，`rsync` 排除根服务运行文件与 `/dist`）：`check:diff`、`lint:style`、`typecheck:strict` 通过，测试 524/524 文件通过（7,323 通过 / 1 跳过），`npm run build` 通过（built in 752ms），`EXIT:0`。隔离合成预览 `http://127.0.0.1:51697`（PID 21243，`/tmp/r37_seed.mjs` 9 行 / 7 条生成样本）验证：API `route=claude` 3 请求 / 0 错误 / 1050 Token（by_model 仅 claude-b、生成速度 P50 60 / P95 75、最慢列表只含 claude 行、近 5 分钟 1 / 今日 3 / 保留累计 3、`retained_range` 全局）、`route=primary` 6 / 1 / 752、`route=compact` 全 0、`usage` 视图带 route 且无 `slowest_requests`、`route=all|unknown|空` 返回 400；仪表盘筛选条 / 标题通道后缀 / 提示 / `#analytics?route=claude` 刷新恢复 / 下钻 `#logs?route=claude&…`（显示 3 / 共 3 条 · 已存储 9 条、`Claude ×` chip）；用量页 `#usage?route=claude`（1.1K / 33.3% / 3 请求）与 全部通道 / 压缩切换（`#usage` 9 请求 / 1.8K，`#usage?route=compact` 0 请求空态）；1440 / 1280 / 390 无横向溢出、控制台 0 错误 0 警告。根服务基线未变（PID 39651、`dist/` 20:42:55/56、`/api/health` 200），本轮未写入根 `dist/` 或切换服务。

## 2026-12-28 · 设计深化第三十六轮：生成速度画像补全（按模型分位、模型生成速度排行、最慢生成、样本分组生成速度）

在 9d7bbe1 基础上继续按用户“设计可以比现在优秀 100 倍，大刀阔斧调整，不限前后端”的授权深化，保持既有行为、配置格式与管理 API 兼容。详见本地报告 `docs/2026-12-28-studio-2-round36.md`。

- 后端按模型生成速度分位：完整视图 `by_model` 行新增 `generation_p50_tps` / `generation_p95_tps` / `generation_samples`（`readModelPercentiles(db, options, "generation_tps")`，复用 `PERCENTILE_SOURCE_SQL.generation_tps` 闭集列与 `readPercentiles` 同一排名公式，无有效样本为 `null` / `null` / `0`，用量视图不包含）；`by_endpoint` 不新增生成速度字段（生成速度是模型属性，与既有 `average_generation_tps` 不含 `by_endpoint` 一致）。
- 后端最慢生成：`LogSlowestGenerationRequest extends LogSlowestRequest { generation_tps: number }`；`LogStatsSnapshot.slowest_generation_requests` 由 `readSlowestGenerationRequests` 查询 `generation_tps IS NOT NULL ORDER BY generation_tps ASC, time DESC, request_id LIMIT 5` 生成（最低生成速度 Top 5），复用 `readSlowestRow`；`LogUsageStatsSnapshot` 的 `Omit` 加入 `slowest_generation_requests`。
- 前端仪表盘：`AnalyticsShared.tsx` 新增 `AnalyticsModelSpeed`（按平均生成速度降序的条形排行，条形宽度按最快模型归一，主值 `x.x tok/s`，meta 含 P50 / P95 / 样本数 / 请求数，无样本模型不参与，点击模型回调 `onOpenModel`）与 `AnalyticsSlowestRequests` 的 `metric="generation"`（主值 `x.x tok/s`，meta 含总耗时与首响应，空态“所选范围暂无带生成速度样本的请求”）；`AnalyticsDashboardPage` 在“生成速度趋势 / 生成速度分布”之后新增“模型生成速度”（`onOpenLogs({ ...range, model })`）与“最慢生成”（`onOpenLog(request_id)`）面板；`modelLatencyCsv` 末尾追加 `average_generation_tps` / `generation_samples` / `generation_p50_tps` / `generation_p95_tps` 四列（19 列）。
- 前端样本概览：`LogSampleGroups.tsx` 用 `generationTokensPerSecond` 累计每个分组的有效生成样本（不足 100ms 或非法样本不计数），分组指标新增“平均生成速度”（无样本显示 `-`），排序新增 `generation`“平均生成速度最低”（升序、无样本排后），说明文案同步；`logs.css` 给 `.log-sample-metrics` 的第 7 项（`div:last-child:nth-child(3n + 1)`）加跨整行规则，避免“x.x tok/s”在窄列折行。
- 回归测试：`test/log-stats-reader.test.ts` 扩展生成速度用例（`by_model` 分位 alpha 200 / 200 / 3、beta 400 / 400 / 1、gamma null / null / 0；`slowest_generation_requests` 顺序 `g-3 100、g-2 200、g-1 200、g-4 400`；usage 不含 `slowest_generation_requests` 与生成速度分位）；`test/logger-analytics.test.ts` usage Omit 与 `by_model` 字段剥离；`test/ui-analytics.test.ts` 新增 `AnalyticsModelSpeed` / `AnalyticsSlowestRequests metric="generation"` 用例并更新 `modelLatencyCsv` 为 19 列；`test/ui-analytics-breakdowns.test.tsx` 新增面板顺序 / 排行 / 下钻测试；`test/ui-log-sample-open-logs.test.tsx` 更新 7 项指标并新增生成速度排序用例；5 个 snapshot fixture 补 `slowest_generation_requests: []`。
- 验证：本地 `lint:style`、`typecheck:strict` 通过；针对性后端 2 文件 / 40 项、前端 7 文件 / 86 项与 `test/ui-log` 33 文件 / 205 项通过；全量 `npx vitest run` 521/522 文件通过（7,313 通过 / 1 跳过），唯一失败为既有抓包文件写入竞态 `test/server-logs.scenarios.ts > redacts credential query values and Cookie headers in stored diagnostics`（`test/helpers/server-test-capture.ts:99` `JSON.parse` 读到写入中的文件，单独重跑 23/23 通过，与本次改动无关）。隔离副本完整 `npm run check`（`/tmp/compactgate-r36-check-20261228205404`，`rsync` 排除根服务运行文件）首次仅既有时序敏感回收用例 5 秒超时，同一副本复跑 `npm test` 522/522 文件通过（7,314 通过 / 1 跳过）、`npm run build` 通过；新空闲端口合成预览与浏览器验证结果见本地报告。

## 2026-12-28 · 设计深化第三十五轮：生成速度全链路（日志按生成速度筛选、仪表盘生成速度趋势与分布下钻）

在 28ab68b 基础上继续按用户“设计可以比现在优秀 100 倍，大刀阔斧调整，不限前后端”的授权深化，保持既有行为、配置格式与管理 API 兼容。详见本地报告 `docs/2026-12-28-studio-2-round35.md`。

- 后端共享生成速度表达式与日志筛选：`logger-helpers.ts` 导出 `LOG_GENERATION_TPS_SQL`（`CASE WHEN json_valid(generation_sample)` 守卫 `json_extract` / `json_type`，规则同 `shared/generation-metrics.ts`，不足 `MIN_GENERATION_DURATION_MS` 或字段非法得 `NULL`），`logger-analytics.ts` 的 `ANALYTICS_ROWS_SQL` 与 `PERCENTILE_SOURCE_SQL.generation_tps` 改用它；`LogPageOptions` / `buildWhereClause` 新增 `minGenerationTps`（`LOG_GENERATION_TPS_SQL >= ?`）与 `maxGenerationTps`（`< ?`，严格小于），无有效样本的 `NULL` 行不命中任一阈值；`GET /api/logs/recent` 解析 `min_generation_tps` / `max_generation_tps`（正整数安全整数，0、负数、小数或非数字返回 400 `ConfigError`），`logger-page.ts` 过滤路径与 `logger.ts` `pageAsync` 只读 worker 条件纳入。
- 后端生成速度趋势与分布：`logger-analytics.ts` 新增 `GENERATION_TPS_BUCKETS`（6 档：0–10 / 10–30 / 30–60 / 60–120 / 120–240 / ≥ 240 tok/s，末档 `max_tps: null`）、`GENERATION_TPS_BUCKET_KEY_SQL` 与 UNION 维度 `generation_tps`，`readSpeedHistogram` 生成完整视图 `generation_tps_histogram: LogSpeedBucket[]`（`{ min_tps, max_tps, requests, error_requests }`，用量视图 `Omit` 排除）；`readTrendPercentiles(db, options, "generation_tps", calendar)` 并入 `trendPercentiles`，`trend` 与 `daily_trend` 每个桶新增 `generation_p50_tps` / `generation_p95_tps`（完整与 usage 视图一致，无样本桶 `null`）。
- 前端仪表盘：`AnalyticsTrendChart` 新增 `metric="average_generation_tps"` 生成速度模式（`stat` 平均 / P50 / P95，图例“平均生成速度 / 生成速度 P50”、轴 `tok/s`、读数标签“生成速度趋势时段”、空态判断）；新增 `AnalyticsSpeedHistogram`（6 档柱体，aria 摘要含 P50 / P95 / 峰值与样本数，`title` 含请求与错误数，点击柱体 `onOpenBucket`）；仪表盘在“首响应后耗时分布”对后新增“生成速度趋势”面板（`AnalyticsSegmented aria-label="生成速度趋势统计"`，`AnalyticsPreferences.speedTrend` 默认 `average`，`#analytics?speed_trend=p50|p95` 深链，非法值忽略）与“生成速度分布”面板（点击桶调用 `onOpenLogs({ ...range, minGenerationTps?, maxGenerationTps? })`，首档省略最小值、末档省略最大值）；`dashboard.css` 增加 `.analytics-speed-histogram` 6 列网格。
- 前端日志页筛选：`log-filter-url.ts` 读写 `min_generation_tps` / `max_generation_tps`；`log-feed-query.ts`、`log-utils.ts`（`fetchLogPage` / `mergeLiveLogPage` / `replayLiveLogEvents` / `logEntryMatchesFilter` 用 `generationTokensPerSecond` 同规则匹配，注释“Mirrors LOG_GENERATION_TPS_SQL”）、`log-views.ts`（保存视图 sanitize 与摘要 `生成速度 ≥ n tok/s` / `生成速度 < n tok/s`）、`log-export.ts`、`useLogFeed.ts`、`LogsPage.tsx`（“最小生成速度”下拉：全部生成速度 / ≥ 10 / ≥ 30 / ≥ 60 / ≥ 120 tok/s；“最大生成速度”下拉：全部生成速度 / < 10 / < 30 / < 60 / < 120 tok/s；URL 自定义值回显；chip“生成速度 ≥ n tok/s × / 生成速度 < n tok/s ×”；进入 `hasActiveFilters`、摘要、导出与保存视图）、`LogSamplesPage.tsx`、`StudioPageOutlet.tsx`、`useStudioPageModels.ts`（`LogDrilldownTarget` 增加 `minGenerationTps` / `maxGenerationTps` 并透传日志页 props / 回调，重置处理器一并清空）。
- 回归测试：`test/log-page-reader.test.ts` 新增“serves generation speed filters through the read worker, excluding rows without a valid sample”（100 行 fixture：200 / 100 / 50 / 20 tok/s、畸形 JSON、不足 100ms、`NULL`，断言 min 100 → 40 且分面 `{all:40, primary:36, compact:4, claude:0}`、状态 `{all:40, normal:20, error:20}`、max 100 → 15、min100/max200 → 20、min201 → 0、min20/max50 → 5、min200+status=error → 10）；`test/server-logs.scenarios.ts` 新增“filters log pages by minimum and maximum generation speed”（`gt-1..gt-6` 与 `min_generation_tps` / `max_generation_tps` 对 `0`、`abc`、`-5`、`1.5` 返回 400）；`test/log-stats-reader.test.ts` 扩展生成速度用例断言 `generation_tps_histogram` 6 档 `[0,0,0,1,2,1]` 与 trend `generation_p50_tps` 200 / `generation_p95_tps` 400（两视图）且 usage 不含直方图；`test/logger-analytics.test.ts` usage `Omit` 加入 `generation_tps_histogram`；新增 `test/ui-log-generation-tps-filter.test.tsx`（实时合并 / 回放匹配、最小 / 最大下拉选项、chip、摘要、自定义值回显、请求参数）；`test/ui-log-filter-url.test.tsx`、`test/ui-log-views.test.tsx`（v1/v2/v3 fixture 与复制链接参数）；`test/ui-analytics.test.ts`（`speedBucketLabel`、趋势图生成速度三统计、直方图渲染与空态、面板分段切换）；`test/ui-analytics-url.test.tsx`（`speed_trend` 读写与独立序列化）、`test/ui-analytics-breakdowns.test.tsx`（点击桶下钻 `maxGenerationTps: 10` / `minGenerationTps: 60, maxGenerationTps: 120` / `minGenerationTps: 240`）及各 fixture 补 `speedTrend: "average"` 与 `generation_tps_histogram: []`。
- 验证：本地 `lint:style`、`typecheck:strict` 通过；针对性后端 4 文件 / 87 项、前端 9 文件 / 105 项与 `test/ui-log` 33 文件 / 204 项通过；全量 `npx vitest run` 521/522 文件通过（7,309 通过 / 1 跳过），唯一失败为 `test/logger-incremental-reclaim.test.ts > reclaims inline body holes without deleting metadata, body bytes=4000` 5 秒超时（与隔离副本 `npm run check` 并发争用磁盘 IO 的时序失败，单独重跑见报告）。隔离副本完整 `npm run check`（`/tmp/compactgate-r35-check-20261228202352`，`rsync` 排除根服务运行文件）首次仅同一样例超时，同一副本复跑 `npm test` 522/522 文件通过（7,310 通过 / 1 跳过）、`npm run build` 通过；新空闲端口合成预览与浏览器验证结果见本地报告。

## 2026-12-28 · 设计深化第三十四轮：生成速度画像（tokens/s 聚合、仪表盘卡片、用量模型表生成速度列与排序/CSV）

在 4d16360 基础上继续按用户“设计可以比现在优秀 100 倍，大刀阔斧调整，不限前后端”的授权深化，保持既有行为、配置格式与管理 API 兼容。详见本地报告 `docs/2026-12-28-studio-2-round34.md`。

- 后端生成速度聚合：`logger-analytics.ts` 新增 `GENERATION_TPS_SQL`（与 `shared/generation-metrics.ts` 的 `readGenerationSample` / `generationTokensPerSecond` 同规则：`CASE WHEN json_valid(generation_sample)` 守卫 `json_extract` / `json_type`，要求 `first_output_ms` 非负数值、`duration_ms >= MIN_GENERATION_DURATION_MS`、`output_tokens` 为非负安全整数，`output_tokens * 1000.0 / duration_ms`；畸形 JSON、布尔、字符串时长、负数、小数输出、缺字段、不足 100ms 均得 `NULL` 不抛错），投影进 `ANALYTICS_ROWS_SQL` 的 `generation_tps` 列并在 `METRIC_SQL` 增加 `AVG(generation_tps) AS average_generation_tps`；`LogStatsMetric` 新增必填 `average_generation_tps: number | null`（经 `readMetric` 进入 summary、trend、by_model、by_route、by_host、by_status、by_credential、by_outcome、by_error、model_mappings、overview 指标与用量视图摘要，`by_endpoint` 显式字段不含）；`LogStatsSummary` 新增完整视图独有的 `generation_p50_tps` / `generation_p95_tps` / `generation_samples`（`PERCENTILE_SOURCE_SQL` 新增 `generation_tps` 闭集列，`readSummary` 调用 `readPercentiles(db, "generation_tps", options)`，`previous.summary` 与 `overview.recent.five_minutes` 自动携带，`LogUsageSummary` 的 `Omit` 与 usage 视图排除）；`by_model` 行新增必填 `average_generation_tps`（完整与 usage 视图都返回）。
- 前端生成速度展示：`analytics-data.ts` 新增 `formatGenerationSpeed`（1 位小数 `x.x tok/s`，null 显示 `-`，与单条日志一致），`AnalyticsShared.tsx` 新增 `speedPair(p50, p95)`；仪表盘“响应耗时”区改名“响应耗时与生成速度”并新增近 5 分钟与所选范围两张生成速度 P50 / P95 卡（meta 含样本数、平均 tok/s、“首个输出至终态”，所选范围卡片复用 `latencyDeltaLabel` 显示较上一周期 P50/P95 变化，2 列网格由 6 卡变 8 卡 = 4 行）；用量页“模型用量”表新增第 11 列“生成速度”（`average_generation_tps`，`UsageModelSortKey` / `USAGE_MODEL_SORT_KEYS` / `usageModelSortValue` 同步，`#usage?model_sort=average_generation_tps` 深链与 `model_dir=asc` 可用，`usageModelCsv` 追加 `average_generation_tps` 列，面板 meta 补“/ 生成速度”）。
- 回归测试：`test/log-stats-reader.test.ts` 新增生成速度用例（4 条合法样本 200 / 200 / 100 / 400 tok/s 与 9 条非法样本混插，断言 summary 平均 225 / P50 200 / P95 400 / 样本 4、trend 与 by_model 平均、usage 视图剥离分位并保留平均）；`test/logger-analytics.test.ts` 更新 usage 视图 `by_model` 投影与 `usage.summary` 的 Omit 断言；`test/ui-analytics.test.ts` 新增 `formatGenerationSpeed` / `speedPair` 用例、8 卡与生成速度卡片断言、上期变化 P50 +25.0% / P95 -20.0%、`usageModelCsv` 新列；`test/ui-analytics-breakdowns.test.tsx` 断言 11 列与 `42.5 tok/s` / `-`、生成速度排序与 `aria-sort`；`test/ui-analytics-url.test.tsx` 断言 `average_generation_tps` 深链解析、序列化与往返；各 fixture 补必填字段。
- 验证：本地 `lint:style`、`typecheck:strict` 通过；针对性 8 文件 / 113 项通过；全量 `vitest run` 520/521 文件通过（7,295 通过 / 1 跳过），唯一失败为既有抓包文件写入竞态 `test/server-logs.scenarios.ts`（单独重跑 22/22 通过，与本次改动无关）。隔离副本完整 `npm run check`（`/tmp/compactgate-r34-check-20261228195840`，`rsync` 排除仓库根 7865 运行文件）一次通过：521 个测试文件、7,296 项通过、1 项既有私有抓包 fixture 跳过，构建 769ms，EXIT 0。隔离预览 `http://127.0.0.1:54695`（PID 72049，父脚本 71827，配置目录 `.../compactgate-isolated-e2e-t8IVEF`，合成数据 `/tmp/r34_seed.mjs` 9 行含 7 条生成样本）验证：API 完整视图 summary 平均 107.857 / P50 80 / P95 250 / 样本 7，近 5 分钟平均 155 / P50 60 / P95 250 / 样本 2，`previous.summary.average_generation_tps` null，`by_model` 平均 gpt-a 166.67 / claude-b 58.33 / gemini-c 80 / 未识别 null，`by_route` primary 145 / claude 58.33，`by_endpoint` 不含该字段；usage 视图 summary 保留平均 107.857、不含 `generation_p50_tps` / `generation_samples` / `duration_p50_ms`，`by_model` 值 gpt-a 4/1/600/80/160/40/680/1625/166.67、claude-b 3/0/900/150/300/0/1050/800/58.33、未识别 1/0/10/5/0/0/15/300/null、gemini-c 1/0/50/7/20/0/57/300/80；仪表盘标题“响应耗时与生成速度”8 卡 2 列 × 4 行（y 297/389/481/572，x 268/844，564×80），“近 5 分钟生成速度 P50 / P95” `60.0 tok/s / 250.0 tok/s`（样本 2 · 平均 155.0 tok/s · 首个输出至终态）、“24 小时生成速度 P50 / P95” `80.0 tok/s / 250.0 tok/s`（样本 7 · 平均 107.9 tok/s · 首个输出至终态），插入 30 小时前 100 tok/s 合成样本后卡片显示“较上一周期 P50 -20.0% · P95 +150.0%”（验证后已删除恢复 9 行）；用量模型表 11 列（meta 含“/ 生成速度”，表头末列“生成速度↕”），行值 gpt-a 4/1/600/80/160/40/26.7%/680/1.63s/166.7 tok/s、claude-b 3/0/900/150/300/0/33.3%/1,050/800ms/58.3 tok/s、未识别模型 1/0/10/5/0/0/0.0%/15/300ms/-、gemini-c 1/0/50/7/20/0/40.0%/57/300ms/80.0 tok/s；点击“生成速度”降序 gpt-a / gemini-c / claude-b / 未识别（hash `#usage?model_sort=average_generation_tps`，`aria-sort=descending`），再点升序 claude-b / gemini-c / gpt-a / 未识别（hash `#usage?model_sort=average_generation_tps&model_dir=asc`），刷新恢复升序；CSV 文件名 `compactgate-usage-models-2026-12-28.csv`、表头 11 列含 `average_generation_tps`、行按当前排序（58.333333333333336 / 80 / 166.66666666666666 / 空）、带 BOM；布局 1440×900 模型表 `scrollWidth == clientWidth == 1114`（11 列全部可见无横向滚动，注入长模型名截断 280px 后仍 1114 == 1114），四面板无重叠（Token 趋势 268,341,513×450；时段明细 793,341,615×450；模型用量 268,804,1140×362；端点分布 268,1178,1140×323），`.main-content` 纵向滚动 1531 > 900，页面 1440 == 1440；1280×800 模型表 954 == 954、无重叠、页面 1280 == 1280；390×844 用量页 390 == 390、模型面板 366 宽、表格在 340px 滚动容器内滚动（833 > 340），仪表盘 8 卡 2 列 × 4 行无重叠、页面 390 == 390；控制台 0 错误；截图 `.playwright-mcp/r34-analytics-speed-cards.png`、`r34-usage-model-speed-column.png`。基线说明：本轮开始时根服务为外部脚本于 17:55 重建的 PID 63405（`dist/` 17:55:15/16，已含第三十轮构建），非本会话操作；交付时再次核对 PID 63405、`/api/health` 200、`dist/server/main.js` 修改时间 17:55:15 未变，本会话未写入根 `dist/`、未向 7865 发信号、未部署或切换现有服务；已按用户要求更新文档并提交推送。真实上游、生产负载与屏幕阅读器未实测。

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
