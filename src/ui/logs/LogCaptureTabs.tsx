/**
 * Roving-tabindex tab strip shared by the capture viewer and the SQLite body
 * viewer: Arrow/Home/End move selection and focus within the strip.
 */
export function LogCaptureTabs<T extends string>({
  views,
  activeStage,
  panelId,
  ariaLabel,
  onSelect
}: {
  views: ReadonlyArray<{ id: T; label: string }>;
  activeStage: T;
  panelId: string;
  ariaLabel: string;
  onSelect: (stage: T) => void;
}) {
  return (
    <div className="log-capture-tabs" role="tablist" aria-label={ariaLabel}>
      {views.map((stage, index) => (
        <button
          key={stage.id}
          type="button"
          role="tab"
          id={`${panelId}-tab-${stage.id}`}
          tabIndex={activeStage === stage.id ? 0 : -1}
          aria-selected={activeStage === stage.id}
          aria-controls={`${panelId}-payload`}
          className={activeStage === stage.id ? "is-active" : ""}
          onClick={() => onSelect(stage.id)}
          onKeyDown={(event) => {
            let next: number;
            switch (event.key) {
              case "ArrowLeft": next = (index + views.length - 1) % views.length; break;
              case "ArrowRight": next = (index + 1) % views.length; break;
              case "Home": next = 0; break;
              case "End": next = views.length - 1; break;
              default: return;
            }
            event.preventDefault();
            onSelect(views[next].id);
            document.getElementById(`${panelId}-tab-${views[next].id}`)?.focus();
          }}
        >
          {stage.label}
        </button>
      ))}
    </div>
  );
}
