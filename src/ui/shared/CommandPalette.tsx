import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { createPortal } from "react-dom";

export interface CommandPaletteCommand {
  id: string;
  label: string;
  hint?: string;
  group: string;
  keywords?: string;
  /** Return a status message to keep the palette open and show feedback. */
  run: () => void | string | Promise<void | string>;
}

export interface CommandPaletteProps {
  open: boolean;
  onClose: () => void;
  commands: CommandPaletteCommand[];
  /** Query-dependent entries appended after the static matches. */
  extraCommands?: (query: string) => CommandPaletteCommand[];
}

function matchesQuery(command: CommandPaletteCommand, query: string): boolean {
  if (!query) return true;
  const haystack = `${command.label} ${command.group} ${command.keywords ?? ""}`.toLowerCase();
  return query.toLowerCase().split(/\s+/).every((token) => haystack.includes(token));
}

/**
 * Keyboard-first navigation and action surface (⌘K / Ctrl+K). Rendering it as
 * a portal keeps it above every page transition and outside transformed
 * ancestors; the component itself owns filtering and active-row selection.
 */
export function CommandPalette({ open, onClose, commands, extraCommands }: CommandPaletteProps) {
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const restoreFocusRef = useRef<HTMLElement | null>(null);
  const listId = useId();
  const optionPrefix = useId();

  const filtered = useMemo(() => {
    const matched = commands.filter((command) => matchesQuery(command, query));
    return extraCommands ? [...matched, ...extraCommands(query)] : matched;
  }, [commands, query, extraCommands]);
  const groups = useMemo(() => {
    const ordered: Array<{ name: string; items: Array<{ command: CommandPaletteCommand; index: number }> }> = [];
    filtered.forEach((command, index) => {
      const last = ordered.at(-1);
      if (last?.name === command.group) last.items.push({ command, index });
      else ordered.push({ name: command.group, items: [{ command, index }] });
    });
    return ordered;
  }, [filtered]);

  useEffect(() => {
    if (!open) return undefined;
    restoreFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setQuery("");
    setActiveIndex(0);
    setFeedback(null);
    setBusy(false);
    const frame = requestAnimationFrame(() => inputRef.current?.focus());
    return () => {
      cancelAnimationFrame(frame);
      restoreFocusRef.current?.focus?.();
    };
  }, [open]);

  useEffect(() => {
    setActiveIndex((current) => Math.min(current, Math.max(0, filtered.length - 1)));
  }, [filtered.length]);

  if (!open) return null;

  const activeCommand = filtered[activeIndex] ?? null;
  const activeOptionId = activeCommand ? `${optionPrefix}-${activeCommand.id}` : undefined;

  async function execute(command: CommandPaletteCommand) {
    if (busy) return;
    setBusy(true);
    try {
      const result = await command.run();
      if (typeof result === "string" && result.length > 0) {
        setFeedback(result);
        setBusy(false);
        return;
      }
    } catch (error) {
      setFeedback(error instanceof Error ? error.message : "操作失败。");
      setBusy(false);
      return;
    }
    setBusy(false);
    onClose();
  }

  function handleKeyDown(event: ReactKeyboardEvent<HTMLInputElement>) {
    if (event.key === "Escape") {
      event.preventDefault();
      onClose();
      return;
    }
    if (event.key === "ArrowDown") {
      event.preventDefault();
      if (filtered.length > 0) setActiveIndex((activeIndex + 1) % filtered.length);
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      if (filtered.length > 0) setActiveIndex((activeIndex - 1 + filtered.length) % filtered.length);
      return;
    }
    if (event.key === "Enter" && activeCommand) {
      event.preventDefault();
      void execute(activeCommand);
    }
  }

  function trapTab(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (event.key !== "Tab") return;
    const panel = panelRef.current;
    if (!panel) return;
    const focusable = [...panel.querySelectorAll<HTMLElement>("input, button:not([disabled])")];
    if (focusable.length === 0) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    const active = document.activeElement;
    if (event.shiftKey && active === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && active === last) {
      event.preventDefault();
      first.focus();
    }
  }

  return createPortal(
    <div className="command-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <div ref={panelRef} className="command-palette" role="dialog" aria-modal="true" aria-label="命令面板" onKeyDown={trapTab}>
        <div className="command-input-row">
          <svg className="command-input-icon" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
            <circle cx="7" cy="7" r="4.5" />
            <path d="m10.5 10.5 3 3" strokeLinecap="round" />
          </svg>
          <input
            ref={inputRef}
            className="command-input"
            type="text"
            value={query}
            placeholder="搜索页面或操作…"
            aria-label="搜索命令"
            role="combobox"
            aria-expanded="true"
            aria-controls={listId}
            aria-activedescendant={activeOptionId}
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => { setQuery(event.target.value); setActiveIndex(0); setFeedback(null); }}
            onKeyDown={handleKeyDown}
          />
          <kbd className="command-kbd">esc</kbd>
        </div>

        <div className="command-results" id={listId} role="listbox" aria-label="命令">
          {filtered.length === 0 && <p className="command-empty" role="status">没有匹配的命令</p>}
          {groups.map((group) => (
            <div className="command-group" key={group.name} role="group" aria-label={group.name}>
              <div className="command-group-label" aria-hidden="true">{group.name}</div>
              {group.items.map(({ command, index }) => (
                <button
                  key={command.id}
                  id={`${optionPrefix}-${command.id}`}
                  type="button"
                  role="option"
                  aria-selected={index === activeIndex}
                  className={`command-option ${index === activeIndex ? "is-active" : ""}`}
                  onMouseMove={() => { if (index !== activeIndex) setActiveIndex(index); }}
                  onClick={() => void execute(command)}
                >
                  <span className="command-option-label">{command.label}</span>
                  {command.hint && <span className="command-option-hint">{command.hint}</span>}
                </button>
              ))}
            </div>
          ))}
        </div>

        <div className="command-footer">
          <span className="command-hints">
            <kbd className="command-kbd">↑↓</kbd> 选择
            <kbd className="command-kbd">↵</kbd> 执行
            <kbd className="command-kbd">esc</kbd> 关闭
          </span>
          <span className="command-feedback" role="status">{feedback ?? ""}</span>
        </div>
      </div>
    </div>,
    document.body
  );
}
