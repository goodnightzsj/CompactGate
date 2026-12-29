import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { analyzeBodyText, findBodyMatches, type BodyMatch, type SseEvent } from "./body-format.js";

type BodyView = "structured" | "raw";

const MAX_RENDERED_SSE_EVENTS = 200;

/**
 * Renders capture or SQLite bodies with an opt-in readable view: JSON is
 * pretty-printed without changing numeric literals, SSE streams become event
 * cards, and both views support literal in-body search. The raw text remains
 * one click away for truncated or malformed payloads.
 */
export function LogBodyContent({ text, emptyText = "（空正文）" }: { text: string | null; emptyText?: string }) {
  const [view, setView] = useState<BodyView>("structured");
  const [query, setQuery] = useState("");
  const [activeMatch, setActiveMatch] = useState(0);
  const containerRef = useRef<HTMLDivElement>(null);
  const analysis = useMemo(() => analyzeBodyText(text), [text]);
  const structured = view === "structured" && analysis.kind !== "text";
  const rawSearch = structured ? null : findBodyMatches(text ?? "", query);
  const jsonSearch = structured && analysis.kind === "json"
    ? findBodyMatches(analysis.formattedJson ?? text ?? "", query)
    : null;
  const sseEvents = structured && analysis.kind === "sse"
    ? analysis.events.slice(0, MAX_RENDERED_SSE_EVENTS).map((event) => {
        const displayed = event.formattedData ?? event.data;
        return { event, displayed, found: findBodyMatches(displayed, query) };
      })
    : [];
  let sseBase = 0;
  const sseEventViews = sseEvents.map((item) => {
    const base = sseBase;
    sseBase += item.found.matches.length;
    return { ...item, base };
  });
  const sseShown = sseBase;
  const sseTotal = sseEvents.reduce((total, item) => total + item.found.total, 0);
  const totalMatches = analysis.kind === "sse" && structured
    ? sseTotal
    : (jsonSearch ?? rawSearch)?.total ?? 0;
  const shownMatches = analysis.kind === "sse" && structured
    ? sseShown
    : (jsonSearch ?? rawSearch)?.matches.length ?? 0;
  const searching = query.trim().length > 0;
  const effectiveActive = shownMatches === 0 ? -1 : Math.min(activeMatch, shownMatches - 1);

  useEffect(() => {
    setActiveMatch(0);
  }, [query, text, view]);

  useEffect(() => {
    if (effectiveActive < 0) return;
    const mark = containerRef.current?.querySelector<HTMLElement>(
      `.log-body-match[data-match-index="${effectiveActive}"]`
    );
    mark?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [effectiveActive, query, view]);

  if (text === null || text.length === 0) {
    return <pre className="log-capture-body">{emptyText}</pre>;
  }

  const kindLabel = analysis.kind === "json"
    ? "JSON"
    : analysis.kind === "sse"
      ? `SSE · ${analysis.events.length} 事件`
      : "文本";

  function stepMatch(delta: 1 | -1) {
    if (shownMatches === 0) return;
    setActiveMatch((current) => {
      const currentActive = Math.min(current, shownMatches - 1);
      return (currentActive + delta + shownMatches) % shownMatches;
    });
  }

  return (
    <div className="log-body-content" ref={containerRef}>
      <div className="log-body-controls">
        {analysis.kind !== "text" && (
          <div className="log-body-view-toggle" role="group" aria-label="正文显示方式">
            <button
              type="button"
              className={view === "structured" ? "is-active" : ""}
              aria-pressed={view === "structured"}
              onClick={() => setView("structured")}
            >
              {analysis.kind === "json" ? "格式化" : "事件"}
            </button>
            <button
              type="button"
              className={view === "raw" ? "is-active" : ""}
              aria-pressed={view === "raw"}
              onClick={() => setView("raw")}
            >
              原始
            </button>
          </div>
        )}
        <span className="log-body-kind">{kindLabel}</span>
        <label className="log-body-search">
          <span className="visually-hidden">查找正文</span>
          <input
            type="search"
            value={query}
            placeholder="查找正文…"
            aria-label="查找正文"
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== "Enter") return;
              event.preventDefault();
              stepMatch(event.shiftKey ? -1 : 1);
            }}
          />
        </label>
        {searching && (
          <>
            <span className={`log-body-match-count ${totalMatches === 0 ? "is-empty" : ""}`} role="status">
              {matchSummary(totalMatches, shownMatches, effectiveActive)}
            </span>
            {shownMatches > 0 && (
              <div className="log-body-match-nav" role="group" aria-label="匹配导航">
                <button
                  type="button"
                  aria-label="上一个匹配"
                  title="上一个匹配 (Shift+Enter)"
                  onClick={() => stepMatch(-1)}
                >
                  ↑
                </button>
                <button
                  type="button"
                  aria-label="下一个匹配"
                  title="下一个匹配 (Enter)"
                  onClick={() => stepMatch(1)}
                >
                  ↓
                </button>
              </div>
            )}
          </>
        )}
      </div>

      {structured && analysis.kind === "json" && (
        <pre className="log-capture-body is-formatted">
          {renderHighlighted(analysis.formattedJson ?? text, jsonSearch?.matches ?? [], 0, effectiveActive)}
        </pre>
      )}

      {structured && analysis.kind === "sse" && (
        <>
          <ol className="log-capture-events" aria-label="SSE 事件列表">
            {sseEventViews.map(({ event, displayed, found, base }, index) => (
              <SseEventCard
                key={index}
                index={index}
                event={event}
                displayed={displayed}
                found={found}
                baseIndex={base}
                activeMatch={effectiveActive}
              />
            ))}
          </ol>
          {analysis.events.length > MAX_RENDERED_SSE_EVENTS && (
            <p className="log-capture-events-more" role="note">
              仅显示前 {MAX_RENDERED_SSE_EVENTS} / 共 {analysis.events.length} 个事件；切换“原始”查看完整正文。
            </p>
          )}
        </>
      )}

      {!structured && (
        <pre className="log-capture-body">
          {renderHighlighted(text, rawSearch?.matches ?? [], 0, effectiveActive)}
        </pre>
      )}
    </div>
  );
}

function SseEventCard({
  index,
  event,
  displayed,
  found,
  baseIndex,
  activeMatch
}: {
  index: number;
  event: SseEvent;
  displayed: string;
  found: { matches: BodyMatch[]; total: number };
  baseIndex: number;
  activeMatch: number;
}) {
  return (
    <li className="log-capture-event">
      <div className="log-capture-event-head">
        <span className="log-capture-event-index">#{index + 1}</span>
        <span className="log-capture-event-name">{event.event ?? "message"}</span>
        {event.id && <span className="log-capture-event-id">id {event.id}</span>}
        <span className="log-capture-event-size">{displayed.length} 字符</span>
      </div>
      <pre className="log-capture-event-data">
        {renderHighlighted(displayed, found.matches, baseIndex, activeMatch)}
      </pre>
    </li>
  );
}

function renderHighlighted(
  text: string,
  matches: BodyMatch[],
  startIndex = 0,
  activeMatch = -1
): ReactNode {
  if (matches.length === 0) return text;
  const parts: ReactNode[] = [];
  let cursor = 0;
  matches.forEach((match, index) => {
    const matchIndex = startIndex + index;
    if (match.start > cursor) parts.push(text.slice(cursor, match.start));
    parts.push(
      <mark
        key={matchIndex}
        className={`log-body-match ${matchIndex === activeMatch ? "is-current" : ""}`}
        data-match-index={matchIndex}
      >
        {text.slice(match.start, match.end)}
      </mark>
    );
    cursor = match.end;
  });
  if (cursor < text.length) parts.push(text.slice(cursor));
  return parts;
}

function matchSummary(total: number, shown: number, active: number): string {
  if (total === 0) return "无匹配";
  const position = `${active + 1} / ${shown}`;
  return total > shown ? `${position} · 共 ${total} 处` : `${position} 处`;
}
