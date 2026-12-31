import { useEffect, useState, type PointerEvent } from "react";
import type { ClaudeScene } from "../../shared/types.js";
import { CLAUDE_SCENES, CLAUDE_SCENE_LABELS } from "../../shared/claude-scheduling.js";
import { formatCompactMetricNumber } from "../shared/format.js";
import { ChartReadout } from "./AnalyticsCharts.js";
import type { SceneTrendBucket } from "./analytics-data.js";

const SCENE_CLASS: Record<ClaudeScene, string> = {
  default: "scene-default",
  long_context: "scene-long_context",
  background: "scene-background",
  web_search: "scene-web_search",
  thinking: "scene-thinking",
  image: "scene-image"
};

function segmentPath(x: number, y: number, width: number, height: number, roundedTop: boolean): string {
  const radius = roundedTop ? Math.min(4, width / 2, height) : 0;
  if (radius <= 0) return `M${x} ${y}h${width}v${height}h${-width}Z`;
  return `M${x} ${y + height}V${y + radius}Q${x} ${y} ${x + radius} ${y}h${width - 2 * radius}Q${x + width} ${y} ${x + width} ${y + radius}V${y + height}Z`;
}

/**
 * Stacked hourly/daily Claude scene request bars. Scene colors follow the
 * fixed CLAUDE_SCENES order so filtering never repaints the remaining series;
 * the palette and surface gap match the validated chart tokens in dashboard.css.
 */
export function AnalyticsSceneTrendChart({ buckets, granularity, onOpenSceneLogs, onOpenBucketLogs, onOpenPeriodLogs }: {
  buckets: SceneTrendBucket[];
  granularity: "hour" | "day";
  /** Opens logs filtered to one scene over the current stats range. */
  onOpenSceneLogs?: (scene: ClaudeScene) => void;
  /** Opens logs filtered to one scene and one clicked trend bucket. */
  onOpenBucketLogs?: (scene: ClaudeScene, bucket: SceneTrendBucket) => void;
  /** Opens logs filtered to the selected bucket's time range. */
  onOpenPeriodLogs?: (bucket: SceneTrendBucket) => void;
}) {
  const [container, setContainer] = useState<HTMLDivElement | null>(null);
  const [width, setWidth] = useState(720);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);

  useEffect(() => {
    if (!container) return;
    const observer = new ResizeObserver(([entry]) => setWidth(Math.max(240, entry.contentRect.width)));
    observer.observe(container);
    return () => observer.disconnect();
  }, [container]);

  const totals = new Map<ClaudeScene, number>();
  for (const bucket of buckets) {
    for (const item of bucket.series) {
      totals.set(item.scene, (totals.get(item.scene) ?? 0) + item.requests);
    }
  }
  const scenes = CLAUDE_SCENES.filter((scene) => (totals.get(scene) ?? 0) > 0);
  const totalRequests = scenes.reduce((sum, scene) => sum + (totals.get(scene) ?? 0), 0);
  const totalErrors = buckets.reduce(
    (sum, bucket) => sum + bucket.series.reduce((errors, item) => errors + item.error_requests, 0),
    0
  );
  if (buckets.length === 0 || scenes.length === 0) {
    return (
      <div className="analytics-chart-empty">
        <strong>当前区间暂无 Claude 场景数据</strong>
        <span>统计仅包含已记录场景的 Claude 请求。</span>
      </div>
    );
  }

  const height = 236;
  const inset = { top: 16, right: 12, bottom: 30, left: 44 };
  const plotWidth = width - inset.left - inset.right;
  const plotHeight = height - inset.top - inset.bottom;
  const band = plotWidth / buckets.length;
  const barWidth = Math.min(24, Math.max(4, band * 0.62));
  const maxTotal = Math.max(1, ...buckets.map((bucket) => bucket.total));
  const tickStep = maxTotal <= 4 ? 1 : Math.ceil(maxTotal / 4);
  const maxTick = Math.ceil(maxTotal / tickStep) * tickStep;
  const ticks = Array.from({ length: Math.floor(maxTick / tickStep) + 1 }, (_, tick) => tick * tickStep);
  const centerX = (index: number) => inset.left + band * (index + 0.5);
  const y = (value: number) => inset.top + (1 - value / maxTick) * plotHeight;
  const selectedIndex = buckets.findIndex((bucket) => bucket.key === selectedKey);
  // Default the readout to the most recent bucket that actually has requests,
  // so the first visible description never reports an empty trailing hour.
  let fallbackIndex = buckets.length - 1;
  for (let cursor = buckets.length - 1; cursor >= 0; cursor -= 1) {
    if (buckets[cursor].total > 0) {
      fallbackIndex = cursor;
      break;
    }
  }
  const index = selectedIndex < 0 ? fallbackIndex : selectedIndex;
  const tickIndexes = [...new Set(
    width < 480 ? [0, buckets.length - 1] : [0, Math.floor((buckets.length - 1) / 2), buckets.length - 1]
  )].filter((tick) => tick >= 0);

  const describeBucket = (bucket: SceneTrendBucket): string => {
    if (bucket.total === 0) return `${bucket.label}：无 Claude 场景请求`;
    const errors = bucket.series.reduce((sum, item) => sum + item.error_requests, 0);
    const parts = bucket.series.map((item) =>
      `${CLAUDE_SCENE_LABELS[item.scene]} ${item.requests}${item.error_requests > 0 ? `（${item.error_requests} 错误）` : ""}`
    );
    return `${bucket.label}：合计 ${bucket.total} 请求，${errors} 错误；${parts.join("、")}`;
  };

  const pickAt = (event: PointerEvent<SVGSVGElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    const position = (event.clientX - rect.left) / rect.width * width;
    const next = Math.min(buckets.length - 1, Math.max(0, Math.floor((position - inset.left) / band)));
    setSelectedKey(buckets[next].key);
  };

  const summaryLabel = `Claude 场景趋势（${granularity === "hour" ? "按小时" : "按天"}）：共 ${totalRequests} 请求，${totalErrors} 错误；`
    + scenes.map((scene) => `${CLAUDE_SCENE_LABELS[scene]} ${totals.get(scene) ?? 0}`).join("、");

  return (
    <div className="analytics-chart-wrap analytics-scene-trend" ref={setContainer}>
      <div className="analytics-scene-legend">
        {scenes.map((scene) => {
          const label = CLAUDE_SCENE_LABELS[scene];
          const content = (
            <>
              <i className="analytics-scene-swatch" aria-hidden="true" />
              {label}
              <b>{formatCompactMetricNumber(totals.get(scene) ?? 0)}</b>
            </>
          );
          return onOpenSceneLogs ? (
            <button
              key={scene}
              type="button"
              className={`analytics-scene-legend-item ${SCENE_CLASS[scene]}`}
              aria-label={`查看 ${label} 趋势日志`}
              title={`查看 ${label} 趋势日志`}
              onClick={() => onOpenSceneLogs(scene)}
            >
              {content}
            </button>
          ) : (
            <span key={scene} className={`analytics-scene-legend-item ${SCENE_CLASS[scene]}`}>
              {content}
            </span>
          );
        })}
      </div>
      <svg
        className="analytics-chart analytics-scene-chart"
        viewBox={`0 0 ${width} ${height}`}
        role="img"
        aria-label={summaryLabel}
        onPointerMove={pickAt}
        onPointerDown={pickAt}
      >
        {ticks.map((tick) => (
          <g key={tick}>
            <line x1={inset.left} x2={width - inset.right} y1={y(tick)} y2={y(tick)} />
            <text x={inset.left - 8} y={y(tick) + 4} textAnchor="end">{formatCompactMetricNumber(tick)}</text>
          </g>
        ))}
        {buckets.map((bucket, bucketIndex) => (
          <rect
            key={`${bucket.key}-hit`}
            className="analytics-chart-hit-target"
            x={inset.left + band * bucketIndex}
            y={inset.top}
            width={band}
            height={plotHeight}
          >
            <title>{`${describeBucket(bucket)}${onOpenBucketLogs ? "。点击柱段查看该场景日志" : ""}`}</title>
          </rect>
        ))}
        {buckets.map((bucket, bucketIndex) => {
          const left = centerX(bucketIndex) - barWidth / 2;
          let cumulative = 0;
          const segments = bucket.series.map((item, itemIndex) => {
            const bottom = cumulative;
            cumulative += item.requests;
            const isTop = itemIndex === bucket.series.length - 1;
            const rawTop = y(cumulative);
            const rawBottom = y(bottom);
            const top = isTop ? rawTop : Math.min(rawBottom, rawTop + 2);
            const segmentHeight = rawBottom - top;
            if (segmentHeight < 1) return null;
            return (
              <g key={item.scene} onClick={onOpenBucketLogs ? () => onOpenBucketLogs(item.scene, bucket) : undefined}>
                <title>
                  {`${bucket.label} · ${CLAUDE_SCENE_LABELS[item.scene]}：${item.requests} 请求${item.error_requests > 0 ? `（${item.error_requests} 错误）` : ""}${onOpenBucketLogs ? "。点击柱段查看该场景日志" : ""}`}
                </title>
                <path
                  className={`analytics-scene-segment ${SCENE_CLASS[item.scene]}${onOpenBucketLogs ? " is-clickable" : ""}`}
                  d={segmentPath(left, top, barWidth, segmentHeight, isTop)}
                />
              </g>
            );
          });
          return <g key={bucket.key}>{segments}</g>;
        })}
        <line
          className="analytics-chart-cursor"
          x1={centerX(index)} x2={centerX(index)}
          y1={inset.top} y2={height - inset.bottom}
        />
        {tickIndexes.map((tick) => (
          <text
            key={buckets[tick].key}
            x={centerX(tick)}
            y={height - 6}
            textAnchor={tick === 0 ? "start" : tick === buckets.length - 1 ? "end" : "middle"}
          >
            {buckets[tick].label}
          </text>
        ))}
      </svg>
      <ChartReadout
        label="Claude 场景趋势时段"
        points={buckets}
        index={index}
        onSelect={(next) => setSelectedKey(buckets[next].key)}
        description={describeBucket(buckets[index])}
      />
      {onOpenPeriodLogs && (
        <button
          type="button"
          className="btn btn-sm analytics-scene-trend-open"
          aria-label={`查看 ${buckets[index].label} 的 Claude 请求日志`}
          onClick={() => onOpenPeriodLogs(buckets[index])}
        >
          查看该时段日志
        </button>
      )}
      <details className="analytics-scene-trend-table">
        <summary>查看数据表</summary>
        <div className="analytics-table-scroll">
          <table className="analytics-table">
            <thead>
              <tr>
                <th scope="col">时间</th>
                {scenes.map((scene) => <th scope="col" key={scene}>{CLAUDE_SCENE_LABELS[scene]}</th>)}
                <th scope="col">合计</th>
              </tr>
            </thead>
            <tbody>
              {buckets.map((bucket) => {
                const counts = new Map(bucket.series.map((item) => [item.scene, item.requests]));
                return (
                  <tr key={bucket.key}>
                    <th scope="row">{bucket.label}</th>
                    {scenes.map((scene) => <td key={scene}>{counts.get(scene) ?? 0}</td>)}
                    <td>{bucket.total}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </details>
    </div>
  );
}
