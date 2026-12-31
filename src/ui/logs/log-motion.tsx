/** Row/card motion primitives and animation grouping shared by the logs table view. */
import { memo, useState, type ReactNode } from "react";
import { AnimatePresence, motion } from "framer-motion";
import type { HTMLMotionProps } from "framer-motion";
import type { RequestLogEntry } from "../../shared/types.js";
import { LogRowCells } from "./LogRowCells.js";
import { groupLogAnimations, sameLogEntries } from "./useStaggeredLogs.js";

export function logEntryKey(entry: RequestLogEntry): string {
  return `${entry.request_id}-${entry.time}`;
}

export function logRowTriggers(): HTMLElement[] {
  return Array.from(document.querySelectorAll<HTMLElement>(
    ".log-table-body tr.log-row[data-log-id], .logs-mobile-list .log-mobile-summary"
  ));
}
export const MotionDiv = motion.div;
export const MotionSpan = motion.span;
export const MotionTr = motion.tr;

export const detailTransition = {
  duration: 0.2,
  ease: [0.16, 1, 0.3, 1] as const
};

// Module-level so the prop identity is stable across renders — a fresh object
// every tick would defeat memoization of the row components below.
export const REDUCED_MOTION_TRANSITION = { duration: 0.01 };

// Keep searchable cells and focusable rows; mount heavy cells near the viewport.
export function LogMotionRow({ reduceMotion, entry, showAllColumns, ...props }: HTMLMotionProps<"tr"> & {
  reduceMotion: boolean; entry: RequestLogEntry; showAllColumns: boolean;
}) {
  const [visible, setVisible] = useState(() => typeof IntersectionObserver === "undefined");
  const [focused, setFocused] = useState(false);
  return <MotionTr {...props} layout layoutDependency={visible && !reduceMotion ? undefined : false}
    viewport={{ margin: "600px 0px" }}
    onViewportEnter={() => setVisible(true)} onViewportLeave={() => setVisible(false)}
    onFocusCapture={() => setFocused(true)}
    onBlurCapture={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setFocused(false); }}>
    <LogRowCells entry={entry} showAllColumns={showAllColumns}
      offscreen={!visible && !focused && props["aria-expanded"] !== true} />
  </MotionTr>;
}

export function LogMotionCard({ reduceMotion, ...props }: HTMLMotionProps<"div"> & { reduceMotion: boolean }) {
  const [visible, setVisible] = useState(false);
  return <MotionDiv {...props} layout layoutDependency={visible && !reduceMotion ? undefined : false}
    onViewportEnter={() => setVisible(true)} onViewportLeave={() => setVisible(false)} />;
}

export type LogGroup = ReturnType<typeof groupLogAnimations>[number];

export const LogAnimationGroup = memo(function LogAnimationGroup({ group, render, initial }: {
  group: LogGroup;
  render: (group: LogGroup) => ReactNode;
  initial: boolean;
}) {
  return <AnimatePresence initial={initial} propagate>{render(group)}</AnimatePresence>;
}, (previous, next) => previous.render === next.render &&
  // initial only controls newly mounted groups, not existing rows.
  (sameLogEntries(previous.group.logs, next.group.logs) ||
    JSON.stringify(previous.group.logs) === JSON.stringify(next.group.logs)));
