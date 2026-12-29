import { useEffect, useId, useRef, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { commandPaletteShortcutLabel, saveShortcutLabel } from "./studio-commands.js";

export interface KeyboardShortcutGroup {
  title: string;
  items: Array<{ keys: string[]; label: string }>;
}

/** Shortcut reference shown by the `?` dialog; mirrors the handlers in StudioApp, ConfigPage and LogsPage. */
export function keyboardShortcutGroups(
  paletteLabel = commandPaletteShortcutLabel(),
  saveLabel = saveShortcutLabel()
): KeyboardShortcutGroup[] {
  return [
    {
      title: "全局",
      items: [
        { keys: [paletteLabel], label: "打开或关闭命令面板" },
        { keys: ["?"], label: "显示或关闭快捷键" },
        { keys: ["Esc"], label: "关闭对话框" }
      ]
    },
    {
      title: "配置页",
      items: [
        { keys: [saveLabel], label: "保存未保存的配置草稿" }
      ]
    },
    {
      title: "请求日志",
      items: [
        { keys: ["J", "K"], label: "在可见请求行之间移动焦点" },
        { keys: ["Enter", "空格"], label: "展开或收起当前行" },
        { keys: ["Esc"], label: "收起详情并回到触发行" },
        { keys: ["/"], label: "聚焦搜索框" },
        { keys: ["P"], label: "暂停或恢复实时日志" }
      ]
    }
  ];
}

/**
 * Keyboard shortcut reference. Rendered as a portal like the command palette
 * so it sits above page transitions; Esc, the close button and the backdrop
 * all dismiss it, and focus returns to where it was opened.
 */
export function KeyboardHelpDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const titleId = useId();
  const closeRef = useRef<HTMLButtonElement>(null);
  const restoreFocusRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!open) return undefined;
    restoreFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const frame = requestAnimationFrame(() => closeRef.current?.focus());
    return () => {
      cancelAnimationFrame(frame);
      restoreFocusRef.current?.focus?.();
    };
  }, [open]);

  if (!open) return null;

  function handleKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return;
    }
    if (event.key === "Tab") {
      // The close button is the only focusable control inside the dialog.
      event.preventDefault();
      closeRef.current?.focus();
    }
  }

  const groups = keyboardShortcutGroups();
  return createPortal(
    <div className="command-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <div className="keyboard-help" role="dialog" aria-modal="true" aria-labelledby={titleId} onKeyDown={handleKeyDown}>
        <header className="keyboard-help-head">
          <h2 id={titleId}>键盘快捷键</h2>
          <button ref={closeRef} type="button" className="btn btn-sm" onClick={onClose}>关闭</button>
        </header>
        <div className="keyboard-help-groups">
          {groups.map((group) => (
            <section key={group.title} className="keyboard-help-group" aria-label={group.title}>
              <h3>{group.title}</h3>
              <dl>
                {group.items.map((item) => (
                  <div key={`${group.title}-${item.label}`} className="keyboard-help-row">
                    <dt>{item.keys.map((key) => <kbd key={key} className="command-kbd">{key}</kbd>)}</dt>
                    <dd>{item.label}</dd>
                  </div>
                ))}
              </dl>
            </section>
          ))}
        </div>
      </div>
    </div>,
    document.body
  );
}
