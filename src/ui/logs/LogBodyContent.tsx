import { useMemo, useState, type ReactNode } from "react";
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
  const analysis = useMemo(() => analyzeBodyText(text), [text]);
  const kindLabel = analysis.kind === "json"
    ? "JSON"
    : analysis.kind === "sse"
      ? `SSE · ${analysis.events.length} 事件`
      : "文本";

  if (text === null || text.length === 0) {
    return <pre className="log-capture-body">{emptyText}</pre>;
  }

  const structured = view === "structured" && analysis.kind !== "text";
  const rawSearch = structured
    ? null
    : findBodyMatches(text, query);
  const jsonSearch = structured && analysis.kind === "json"
    ? findBodyMatches(analysis.formattedJson ?? text, query)
    : null;
  const sseEvents = structured && analysis.kind === "sse"
    ? analysis.events.slice(0, MAX_RENDERED_SSE_EVENTS).map((event) => {
        const displayed = event.formattedData ?? event.data;
        return { event, displayed, found: findBodyMatches(displayed, query) };
      })
    : [];
  const sseShown = sseEvents.reduce((total, item) => total + item.found.matches.length, 0);
  const sseTotal = sseEvents.reduce((total, item) => total + item.found.total, 0);
  const totalMatches = analysis.kind === "sse" && structured
    ? sseTotal
    : (jsonSearch ?? rawSearch)?.total ?? 0;
  const shownMatches = analysis.kind === "sse" && structured
    ? sseShown
    : (jsonSearch ?? rawSearch)?.matches.length ?? 0;
  const searching = query.trim().length > 0;

  return (
    <div className="log-body-content">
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
          />
        </label>
        {searching && (
          <span className={`log-body-match-count ${totalMatches === 0 ? "is-empty" : ""}`} role="status">
            {matchSummary(totalMatches, shownMatches)}
          </span>
        )}
      </div>

      {structured && analysis.kind === "json" && (
        <pre className="log-capture-body is-formatted">
          {renderHighlighted(analysis.formattedJson ?? text, jsonSearch?.matches ?? [])}
        </pre>
      )}

      {structured && analysis.kind === "sse" && (
        <>
          <ol className="log-capture-events" aria-label="SSE 事件列表">
            {sseEvents.map(({ event, displayed, found }, index) => (
              <SseEventCard key={index} index={index} event={event} displayed={displayed} found={found} />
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
          {renderHighlighted(text, rawSearch?.matches ?? [])}
        </pre>
      )}
    </div>
  );
}

function SseEventCard({
  index,
  event,
  displayed,
  found
}: {
  index: number;
  event: SseEvent;
  displayed: string;
  found: { matches: BodyMatch[]; total: number };
}) {
  return (
    <li className="log-capture-event">
      <div className="log-capture-event-head">
        <span className="log-capture-event-index">#{index + 1}</span>
        <span className="log-capture-event-name">{event.event ?? "message"}</span>
        {event.id && <span className="log-capture-event-id">id {event.id}</span>}
        <span className="log-capture-event-size">{displayed.length} 字符</span>
      </div>
      <pre className="log-capture-event-data">{renderHighlighted(displayed, found.matches)}</pre>
    </li>
  );
}

function renderHighlighted(text: string, matches: BodyMatch[]): ReactNode {
  if (matches.length === 0) return text;
  const parts: ReactNode[] = [];
  let cursor = 0;
  matches.forEach((match, index) => {
    if (match.start > cursor) parts.push(text.slice(cursor, match.start));
    parts.push(
      <mark key={index} className="log-body-match">
        {text.slice(match.start, match.end)}
      </mark>
    );
    cursor = match.end;
  });
  if (cursor < text.length) parts.push(text.slice(cursor));
  return parts;
}

function matchSummary(total: number, shown: number): string {
  if (total === 0) return "无匹配";
  return total > shown ? `共 ${total} 处 · 已高亮前 ${shown} 处` : `${total} 处`;
}
