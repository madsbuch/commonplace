// ---------------------------------------------------------------------------
// A checklist item block in the editor (CHK-1, CHK-3): a checkable box on the
// left and rich inline text beside it, muted with strikethrough when checked.
// ---------------------------------------------------------------------------

// Spec: CHK-1, CHK-3
export function ChecklistBlock(props: {
  checked: boolean;
  editable: boolean;
  contentRef: (node: HTMLElement | null) => void;
  onCheckedChange: (checked: boolean) => void;
}) {
  return (
    <div
      className={props.checked ? "checklist-block is-checked" : "checklist-block"}
      data-checked={props.checked ? "true" : "false"}
    >
      <div className="checklist-gutter" contentEditable={false} onKeyDown={(e) => e.stopPropagation()}>
        <button
          type="button"
          role="checkbox"
          aria-checked={props.checked}
          aria-label={props.checked ? "Uncheck item" : "Check item"}
          className={props.checked ? "checklist-box is-checked" : "checklist-box"}
          disabled={!props.editable}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => {
            if (props.editable) props.onCheckedChange(!props.checked);
          }}
        >
          {props.checked ? (
            <svg
              width="12"
              height="12"
              viewBox="0 0 16 16"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.4"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden
            >
              <path d="M3.2 8.4 6.5 11.7 12.8 4.6" />
            </svg>
          ) : null}
        </button>
      </div>
      <div className="checklist-body" ref={props.contentRef} />
    </div>
  );
}
