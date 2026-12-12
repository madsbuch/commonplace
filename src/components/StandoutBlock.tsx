// ---------------------------------------------------------------------------
// A standout block in the editor (STAND-1, STAND-2): a framed, softly tinted
// callout box with a tone icon on the left (clickable to switch tones when
// editable) and rich inline text beside it.
// ---------------------------------------------------------------------------

import { useEffect, useRef, useState } from "react";
import { STANDOUT_TONE_LABELS, STANDOUT_TONES, type StandoutTone } from "../lib/standoutModel";

function ToneIcon(props: { tone: StandoutTone }) {
  switch (props.tone) {
    case "note":
      return (
        <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
          <path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z" />
        </svg>
      );
    case "insight":
      return (
        <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
          <path d="M9 18h6" />
          <path d="M10 22h4" />
          <path d="M12 2a7 7 0 0 0-4 12.7c.6.5 1 1.2 1 2v.3h6v-.3c0-.8.4-1.5 1-2A7 7 0 0 0 12 2z" />
        </svg>
      );
    case "question":
      return (
        <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
          <circle cx="12" cy="12" r="9.5" />
          <path d="M9.4 9.3a2.8 2.8 0 0 1 5.3.9c0 1.8-2.7 2.2-2.7 3.8" />
          <circle cx="12" cy="17.2" r="0.6" fill="currentColor" />
        </svg>
      );
    case "warning":
      return (
        <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
          <path d="M10.3 3.9 2.4 18a2 2 0 0 0 1.7 3h15.8a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z" />
          <path d="M12 9v4.5" />
          <circle cx="12" cy="17" r="0.6" fill="currentColor" />
        </svg>
      );
  }
}

// Spec: STAND-1, STAND-2
export function StandoutBlock(props: {
  tone: StandoutTone;
  editable: boolean;
  contentRef: (node: HTMLElement | null) => void;
  onToneChange: (tone: StandoutTone) => void;
}) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!props.editable) setOpen(false);
  }, [props.editable]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (wrapRef.current && e.target instanceof Node && !wrapRef.current.contains(e.target)) {
        setOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        setOpen(false);
      }
    };
    document.addEventListener("pointerdown", onDown, true);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("pointerdown", onDown, true);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [open]);

  const label = STANDOUT_TONE_LABELS[props.tone];

  return (
    <aside className={`standout-block standout-${props.tone}`} data-tone={props.tone}>
      <div className="standout-gutter" contentEditable={false} onKeyDown={(e) => e.stopPropagation()}>
        {props.editable ? (
          <div className="standout-picker-wrap" ref={wrapRef}>
            <button
              type="button"
              className="standout-tone-button"
              aria-label={`Standout tone: ${label}`}
              aria-haspopup="menu"
              aria-expanded={open}
              title={`${label} — click or press Tab to change tone`}
              onClick={() => setOpen((o) => !o)}
            >
              <ToneIcon tone={props.tone} />
            </button>
            {open ? (
              <div className="standout-tone-menu" role="menu" aria-label="Standout tone">
                {STANDOUT_TONES.map((t) => (
                  <button
                    key={t}
                    type="button"
                    role="menuitemradio"
                    aria-checked={t === props.tone}
                    className={t === props.tone ? `standout-tone-option standout-${t} active` : `standout-tone-option standout-${t}`}
                    onClick={() => {
                      setOpen(false);
                      if (t !== props.tone) props.onToneChange(t);
                    }}
                  >
                    <span className="standout-tone-swatch" aria-hidden>
                      <ToneIcon tone={t} />
                    </span>
                    <span>{STANDOUT_TONE_LABELS[t]}</span>
                  </button>
                ))}
              </div>
            ) : null}
          </div>
        ) : (
          <span className="standout-tone-icon" aria-label={label}>
            <ToneIcon tone={props.tone} />
          </span>
        )}
      </div>
      <div className="standout-body" ref={props.contentRef} />
    </aside>
  );
}
