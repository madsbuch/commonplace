// ---------------------------------------------------------------------------
// A display maths block in the editor (MATH-1, MATH-2): renders multi-line
// LaTeX centered in display style, and opens an inline live-preview editor
// when clicked or freshly inserted via `$$ `, `$$` + Enter, or `/math`.
// ---------------------------------------------------------------------------

import { useEffect, useMemo, useRef, useState } from "react";
import { renderDisplayMath } from "../lib/mathModel";
import { LatexAutocompleteMenu, useLatexAutocomplete } from "./LatexAutocomplete";

const MAC = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);
const DONE_HINT = MAC ? "⌘↵" : "Ctrl+Enter";

// Spec: MATH-1, MATH-2
export function MathBlock(props: {
  latex: string;
  editable: boolean;
  onChange: (latex: string) => void;
  onReturnFocus: () => void;
}) {
  const [text, setText] = useState(props.latex);
  const [editing, setEditing] = useState(() => props.editable && props.latex === "");
  const areaRef = useRef<HTMLTextAreaElement | null>(null);
  const editWrapRef = useRef<HTMLDivElement | null>(null);
  const shouldFocusRef = useRef(
    props.editable &&
      props.latex === "" &&
      typeof document !== "undefined" &&
      Boolean(document.activeElement?.closest(".bn-editor")),
  );

  // Sync incoming edits from elsewhere (e.g. peer sync) when not actively editing.
  useEffect(() => {
    if (!editing) setText(props.latex);
  }, [props.latex, editing]);

  useEffect(() => {
    if (!props.editable) setEditing(false);
  }, [props.editable]);

  useEffect(() => {
    if (!editing || !shouldFocusRef.current) return;
    // Defer past the triggering Enter/Space keydown so it doesn't insert into the textarea.
    // The flag is cleared once focused: an effect cleaned up before its timer (StrictMode runs it twice) must leave it set.
    const t = setTimeout(() => {
      shouldFocusRef.current = false;
      const el = areaRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(el.value.length, el.value.length);
      }
    }, 0);
    return () => clearTimeout(t);
  }, [editing]);

  const rendered = useMemo(() => renderDisplayMath(text), [text]);

  const openEditor = () => {
    if (!props.editable) return;
    shouldFocusRef.current = true;
    setText(props.latex);
    setEditing(true);
  };

  const commitAndClose = (returnFocus = false) => {
    if (text !== props.latex) props.onChange(text);
    setEditing(false);
    if (returnFocus) setTimeout(props.onReturnFocus, 0);
  };

  const updateText = (next: string) => {
    setText(next);
    props.onChange(next);
  };

  const ac = useLatexAutocomplete({
    text,
    inputRef: areaRef,
    onApply: (nextText) => updateText(nextText),
  });

  if (editing && props.editable) {
    return (
      <div
        ref={editWrapRef}
        className="math-block math-block-edit"
        contentEditable={false}
        onKeyDown={(e) => e.stopPropagation()}
        onBlur={(e) => {
          const nextTarget = e.relatedTarget;
          if (nextTarget instanceof Node && editWrapRef.current?.contains(nextTarget)) return;
          commitAndClose();
        }}
      >
        <div className="math-block-preview" aria-live="polite">
          {rendered.html ? (
            <div className="math-block-katex" dangerouslySetInnerHTML={{ __html: rendered.html }} />
          ) : (
            <span className="math-block-empty-preview">Equation preview</span>
          )}
        </div>
        {rendered.error ? (
          <p className="math-block-error" role="alert">
            {rendered.error}
          </p>
        ) : null}
        <div className="math-block-source" data-value={text || " "}>
          <textarea
            ref={areaRef}
            className="math-block-input"
            value={text}
            rows={1}
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            autoComplete="off"
            aria-label="LaTeX equation"
            placeholder="\\int_0^\\infty e^{-x^2}\\,dx = \\frac{\\sqrt{\\pi}}{2}"
            onChange={(e) => {
              updateText(e.currentTarget.value);
              ac.syncCaret(e.currentTarget.selectionStart);
            }}
            onClick={() => ac.syncCaret()}
            onSelect={() => ac.syncCaret()}
            onKeyUp={() => ac.syncCaret()}
            onKeyDown={(e) => {
              if (ac.handleKeyDown(e)) return;
              if ((e.key === "Enter" && (e.metaKey || e.ctrlKey)) || e.key === "Escape") {
                e.preventDefault();
                commitAndClose(true);
                return;
              }
              if (e.key === "Tab" && !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey) {
                e.preventDefault();
                const el = e.currentTarget;
                if (!document.execCommand("insertText", false, "  ")) {
                  el.setRangeText("  ", el.selectionStart, el.selectionEnd, "end");
                }
                updateText(el.value);
                ac.syncCaret(el.selectionStart);
              }
            }}
          />
        </div>
        <LatexAutocompleteMenu
          open={ac.open}
          anchorRef={areaRef}
          matches={ac.matches}
          activeIndex={ac.activeIndex}
          onHover={ac.setActiveIndex}
          onSelect={ac.selectItem}
        />
        <div className="math-block-bar">
          <span>LaTeX</span>
          <button
            type="button"
            className="math-block-done"
            onClick={() => commitAndClose(true)}
          >
            Done <kbd>{DONE_HINT}</kbd>
          </button>
        </div>
      </div>
    );
  }

  return (
    <div
      className={props.editable ? "math-block math-block-view editable" : "math-block math-block-view"}
      contentEditable={false}
      role={props.editable ? "button" : undefined}
      tabIndex={props.editable ? 0 : undefined}
      aria-label={props.editable ? "Edit equation" : undefined}
      onClick={openEditor}
      onKeyDown={(e) => {
        if (props.editable && (e.key === "Enter" || e.key === " ")) {
          e.preventDefault();
          e.stopPropagation();
          openEditor();
        }
      }}
    >
      {rendered.html ? (
        <div className="math-block-katex" dangerouslySetInnerHTML={{ __html: rendered.html }} />
      ) : props.editable ? (
        <span className="math-block-empty">Add equation…</span>
      ) : null}
      {rendered.error ? <p className="math-block-error inline">{rendered.error}</p> : null}
    </div>
  );
}
