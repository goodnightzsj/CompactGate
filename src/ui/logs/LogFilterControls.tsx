import { useMemo } from "react";
import type { LogDrilldownFilter, LogStatusKind, RouteKind, StatusLogCounts } from "../../shared/types.js";
import { DateRangePicker } from "../analytics/DateRangePicker.js";
import { CustomSelect } from "../shared/CustomSelect.js";
import {
  activeLogTimePreset,
  applyLogDateRange,
  applyLogTimePreset,
  LOG_TIME_PRESETS,
  logDrilldownDateInputs
} from "./log-time-presets.js";
import { logRouteFilterOptions, logStatusFilterOptions } from "./log-utils.js";

/** Quick time presets shared by the logs toolbar and the samples quick filters. */
export function LogTimePresetButtons({ drilldown, onDrilldownChange }: {
  drilldown: LogDrilldownFilter | undefined;
  onDrilldownChange: (filter: LogDrilldownFilter) => void;
}) {
  const activePreset = activeLogTimePreset(drilldown);
  return (
    <div className="logs-time-presets" role="group" aria-label="快捷时间范围">
      {LOG_TIME_PRESETS.map((preset) => {
        const active = activePreset === preset.id;
        return (
          <button
            key={preset.id}
            type="button"
            className={`logs-time-preset ${active ? "is-active" : ""}`}
            aria-pressed={active}
            onClick={() => onDrilldownChange(applyLogTimePreset(drilldown, preset, Date.now()))}
          >
            {preset.label}
          </button>
        );
      })}
    </div>
  );
}

/** Calendar day range picker paired with the quick presets. */
export function LogDateRangeFilter({ drilldown, onDrilldownChange }: {
  drilldown: LogDrilldownFilter | undefined;
  onDrilldownChange: (filter: LogDrilldownFilter) => void;
}) {
  const pickerDates = useMemo(() => logDrilldownDateInputs(drilldown), [drilldown]);
  return (
    <DateRangePicker
      from={pickerDates.from}
      to={pickerDates.to}
      triggerLabel={drilldown?.calendar_tz ? undefined : "选择日期"}
      active={Boolean(drilldown?.calendar_tz)}
      onApply={(from, to) => onDrilldownChange(applyLogDateRange(drilldown, from, to))}
    />
  );
}

/** "只看错误" toggle mirrored to the status filter. */
export function LogErrorFilterToggle({ statusFilter, onStatusFilterChange }: {
  statusFilter: "all" | LogStatusKind;
  onStatusFilterChange: (status: "all" | LogStatusKind) => void;
}) {
  return (
    <div className="log-error-filter-field">
      <span className="log-error-filter-label" aria-hidden="true" />
      <button
        className={`log-error-filter ${statusFilter === "error" ? "is-active" : ""}`}
        type="button"
        aria-pressed={statusFilter === "error"}
        onClick={() => onStatusFilterChange(statusFilter === "error" ? "all" : "error")}
      >
        <span className="log-error-filter-dot" aria-hidden="true" />
        {statusFilter === "error" ? "全部状态" : "只看错误"}
      </button>
    </div>
  );
}

/** Channel and status selects of the primary filter row. */
export function LogRouteStatusSelects({
  routeFilter,
  statusFilter,
  logCounts,
  statusCounts,
  onRouteFilterChange,
  onStatusFilterChange
}: {
  routeFilter: "all" | RouteKind;
  statusFilter: "all" | LogStatusKind;
  logCounts: Record<"all" | RouteKind, number>;
  statusCounts: StatusLogCounts;
  onRouteFilterChange: (route: "all" | RouteKind) => void;
  onStatusFilterChange: (status: "all" | LogStatusKind) => void;
}) {
  return (
    <>
      <CustomSelect
        label="通道"
        value={routeFilter}
        options={logRouteFilterOptions(logCounts)}
        onChange={(value) => onRouteFilterChange(value as "all" | RouteKind)}
      />
      <CustomSelect
        label="状态"
        value={statusFilter}
        options={logStatusFilterOptions(statusCounts)}
        onChange={(value) => onStatusFilterChange(value as "all" | LogStatusKind)}
      />
    </>
  );
}
