import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { MAX_LOG_RANGE_DAYS } from "../../shared/log-range.js";
import { clamp } from "../shared/format.js";
import { inputDate, parseInputDate } from "./analytics-data.js";

const WEEKDAYS = ["一", "二", "三", "四", "五", "六", "日"];
const DAY_MOVES: Record<string, number> = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 };

interface DatePreset {
  label: string;
  range: () => { from: string; to: string };
}

const PRESETS: DatePreset[] = [
  { label: "今天", range: () => recentDays(1) },
  { label: "昨天", range: yesterday },
  { label: "近 7 天", range: () => recentDays(7) },
  { label: "近 30 天", range: () => recentDays(30) }
];

export function DateRangePicker({
  from,
  to,
  onApply,
  triggerLabel,
  active = false
}: {
  from: string;
  to: string;
  onApply: (from: string, to: string) => void;
  /** Replaces the formatted range in the trigger while no calendar range is shown. */
  triggerLabel?: string;
  /** Highlights the trigger while a calendar range is the active filter. */
  active?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [draftFrom, setDraftFrom] = useState(from);
  const [draftTo, setDraftTo] = useState(to);
  const [selectingEnd, setSelectingEnd] = useState(false);
  const [visibleMonth, setVisibleMonth] = useState(() => monthStart(to));
  const [focusedDate, setFocusedDate] = useState(to);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const [placement, setPlacement] = useState<CSSProperties | null>(null);
  const panelId = useId();
  const calendarDays = useMemo(() => monthGrid(visibleMonth), [visibleMonth]);
  const today = inputDate(new Date());

  useLayoutEffect(() => {
    if (!open) return;
    function place() {
      const trigger = triggerRef.current;
      const panel = panelRef.current;
      if (!trigger || !panel) return;
      const rect = trigger.getBoundingClientRect();
      const width = Math.min(352, window.innerWidth - (window.innerWidth <= 360 ? 8 : 24));
      const maxHeight = window.innerHeight - 24;
      const height = Math.min(panel.scrollHeight + 2, maxHeight);
      const narrow = window.innerWidth <= 760;
      setPlacement({
        width,
        maxHeight,
        left: narrow ? (window.innerWidth - width) / 2 : clamp(rect.left, 12, window.innerWidth - width - 12),
        top: narrow ? Math.max(12, (window.innerHeight - height) / 2) : clamp(rect.bottom + 8, 12, window.innerHeight - height - 12)
      });
    }
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [open]);

  useEffect(() => {
    if (!open) {
      setDraftFrom(from);
      setDraftTo(to);
      setSelectingEnd(false);
    }
  }, [from, open, to]);

  useEffect(() => {
    if (!open) {
      return undefined;
    }

    function handlePointerDown(event: Event) {
      if (!rootRef.current?.contains(event.target as Node) && !panelRef.current?.contains(event.target as Node)) {
        setOpen(false);
      }
    }

    function handleKeyDown(event: globalThis.KeyboardEvent) {
      if (event.key === "Escape") {
        event.preventDefault();
        setOpen(false);
        requestAnimationFrame(() => triggerRef.current?.focus());
      }
    }

    document.addEventListener("pointerdown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    document.addEventListener("focusin", handlePointerDown);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
      document.removeEventListener("focusin", handlePointerDown);
    };
  }, [open]);

  useEffect(() => {
    if (!open) {
      return;
    }
    const frame = requestAnimationFrame(() => {
      panelRef.current
        ?.querySelector<HTMLButtonElement>(`[data-calendar-date="${focusedDate}"]`)
        ?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [focusedDate, open, visibleMonth]);

  function focusOn(value: string) {
    setFocusedDate(value);
    setVisibleMonth(monthStart(value));
  }

  function exceedsCap(value: string) {
    return parseInputDate(value) > addDays(draftFrom, MAX_LOG_RANGE_DAYS - 1);
  }

  function showPicker() {
    setDraftFrom(from);
    setDraftTo(to);
    focusOn(to);
    setSelectingEnd(false);
    setOpen(true);
  }

  function chooseDate(value: string) {
    if (selectingEnd) {
      if (parseInputDate(value) < parseInputDate(draftFrom)) {
        setDraftFrom(value);
        setDraftTo(value);
        focusOn(value);
        return;
      }
      if (exceedsCap(value)) {
        return;
      }
      setDraftTo(value);
      setSelectingEnd(false);
    } else {
      setDraftFrom(value);
      setDraftTo(value);
      setSelectingEnd(true);
    }
    focusOn(value);
  }

  function selectPreset(preset: DatePreset) {
    const range = preset.range();
    setDraftFrom(range.from);
    setDraftTo(range.to);
    focusOn(range.to);
    setSelectingEnd(false);
  }

  function apply() {
    onApply(draftFrom, draftTo);
    setOpen(false);
    requestAnimationFrame(() => triggerRef.current?.focus());
  }

  function moveFocus(days: number) {
    focusOn(inputDate(addDays(focusedDate, days)));
  }

  function moveMonth(months: number) {
    focusOn(shiftMonth(focusedDate, months));
  }

  function handleDayKeyDown(event: KeyboardEvent<HTMLButtonElement>) {
    if (event.key in DAY_MOVES) {
      event.preventDefault();
      moveFocus(DAY_MOVES[event.key]);
      return;
    }
    if (event.key === "Home" || event.key === "End") {
      event.preventDefault();
      const weekday = (parseInputDate(focusedDate).getDay() + 6) % 7;
      moveFocus(event.key === "Home" ? -weekday : 6 - weekday);
      return;
    }
    if (event.key === "PageUp" || event.key === "PageDown") {
      event.preventDefault();
      moveMonth(event.key === "PageUp" ? -1 : 1);
    }
  }

  return (
    <div className="usage-date-picker" ref={rootRef}>
      <span className="usage-date-picker-label">日期范围</span>
      <button
        ref={triggerRef}
        type="button"
        className={`usage-date-trigger${active ? " is-active" : ""}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => open ? setOpen(false) : showPicker()}
        onKeyDown={(event) => {
          if (!open && (event.key === "ArrowDown" || event.key === "Enter")) {
            event.preventDefault();
            showPicker();
          }
        }}
      >
        <CalendarIcon />
        <span>{triggerLabel ?? formatRange(from, to)}</span>
        <ChevronIcon open={open} />
      </button>

      {open && createPortal(
        <div
          ref={panelRef}
          id={panelId}
          className="usage-date-popover"
          role="dialog"
          aria-label="选择日期范围"
          style={placement ?? { visibility: "hidden" }}
          onKeyDown={(event) => {
            if (event.key !== "Tab") return;
            const buttons = event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not([tabindex="-1"]):not(:disabled)');
            const boundary = event.shiftKey ? buttons[0] : buttons[buttons.length - 1];
            if (event.target !== boundary) return;
            event.preventDefault();
            setOpen(false);
            triggerRef.current?.focus();
          }}
        >
          <div className="usage-date-presets" aria-label="快捷日期范围">
            {PRESETS.map((preset) => {
              const range = preset.range();
              const active = range.from === draftFrom && range.to === draftTo;
              return (
                <button
                  key={preset.label}
                  type="button"
                  className={active ? "is-active" : ""}
                  aria-pressed={active}
                  onClick={() => selectPreset(preset)}
                >
                  {preset.label}
                </button>
              );
            })}
          </div>

          <div className="usage-date-summary" aria-live="polite">
            <span><small>开始</small>{formatDay(draftFrom)}</span>
            <span aria-hidden="true">→</span>
            <span><small>结束</small>{formatDay(draftTo)}</span>
          </div>

          <div className="usage-calendar-head">
            <button type="button" aria-label="上个月" onClick={() => moveMonth(-1)}>‹</button>
            <strong>{formatMonth(visibleMonth)}</strong>
            <button type="button" aria-label="下个月" onClick={() => moveMonth(1)}>›</button>
          </div>

          <div className="usage-calendar" role="grid" aria-label={formatMonth(visibleMonth)}>
            <div className="usage-calendar-row" role="row">
            {WEEKDAYS.map((weekday) => (
              <span key={weekday} className="usage-calendar-weekday" role="columnheader">{weekday}</span>
            ))}
            </div>
            {Array.from({ length: 6 }, (_, week) => (
            <div className="usage-calendar-row" role="row" key={calendarDays[week * 7]}>
            {calendarDays.slice(week * 7, week * 7 + 7).map((value) => {
              const outside = monthStart(value) !== visibleMonth;
              const inRange = value >= draftFrom && value <= draftTo;
              const boundary = value === draftFrom || value === draftTo;
              const disabled = selectingEnd && exceedsCap(value);
              return (
                <span key={value} className="usage-calendar-cell" role="gridcell" aria-selected={inRange}>
                  <button
                    type="button"
                    data-calendar-date={value}
                    className={[
                      outside && "is-outside",
                      inRange && "is-in-range",
                      boundary && "is-boundary",
                      value === today && "is-today",
                      disabled && "is-disabled"
                    ].filter(Boolean).join(" ")}
                    aria-label={formatAccessibleDay(value)}
                    aria-disabled={disabled}
                    tabIndex={value === focusedDate ? 0 : -1}
                    onClick={() => chooseDate(value)}
                    onKeyDown={handleDayKeyDown}
                  >
                    {parseInputDate(value).getDate()}
                  </button>
                </span>
              );
            })}
            </div>
            ))}
          </div>

          <div className="usage-date-actions">
            <small>{selectingEnd ? "选择结束日期，最多 31 天" : "最多选择 31 天"}</small>
            <button type="button" className="btn btn-primary btn-sm" onClick={apply}>应用</button>
          </div>
        </div>,
        document.body
      )}
    </div>
  );
}

function recentDays(days: number): { from: string; to: string } {
  const to = inputDate(new Date());
  return { from: inputDate(addDays(to, 1 - days)), to };
}

function yesterday(): { from: string; to: string } {
  const value = inputDate(addDays(inputDate(new Date()), -1));
  return { from: value, to: value };
}

function addDays(value: string, days: number): Date {
  const date = parseInputDate(value);
  date.setDate(date.getDate() + days);
  return date;
}

function monthStart(value: string): string {
  const date = parseInputDate(value);
  return inputDate(new Date(date.getFullYear(), date.getMonth(), 1));
}

function shiftMonth(value: string, offset: number): string {
  const date = parseInputDate(value);
  const last = new Date(date.getFullYear(), date.getMonth() + offset + 1, 0);
  return inputDate(new Date(last.getFullYear(), last.getMonth(), Math.min(date.getDate(), last.getDate())));
}

function monthGrid(value: string): string[] {
  const start = inputDate(addDays(value, -((parseInputDate(value).getDay() + 6) % 7)));
  return Array.from({ length: 42 }, (_, index) => inputDate(addDays(start, index)));
}

function zhDate(value: string, options: Intl.DateTimeFormatOptions): string {
  return new Intl.DateTimeFormat("zh-CN", options).format(parseInputDate(value));
}

function formatRange(from: string, to: string): string {
  const startLabel = zhDate(from, { year: "numeric", month: "2-digit", day: "2-digit" });
  const endLabel = zhDate(to, { month: "2-digit", day: "2-digit" });
  return `${startLabel} - ${endLabel}`;
}

function formatDay(value: string): string {
  return zhDate(value, { month: "short", day: "numeric" });
}

function formatMonth(value: string): string {
  return zhDate(value, { year: "numeric", month: "long" });
}

function formatAccessibleDay(value: string): string {
  return zhDate(value, { year: "numeric", month: "long", day: "numeric", weekday: "long" });
}

function CalendarIcon() {
  return (
    <svg className="usage-date-icon" viewBox="0 0 24 24" aria-hidden="true">
      <path d="M7 3v3M17 3v3M4.5 9h15M6 5h12a2 2 0 0 1 2 2v12H4V7a2 2 0 0 1 2-2Z" />
    </svg>
  );
}

function ChevronIcon({ open }: { open: boolean }) {
  return (
    <svg className={`usage-date-chevron ${open ? "is-open" : ""}`} viewBox="0 0 16 16" aria-hidden="true">
      <path d="m4 6 4 4 4-4" />
    </svg>
  );
}
