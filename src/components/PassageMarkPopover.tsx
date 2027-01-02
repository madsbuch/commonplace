// Spec: LIB-47
// A passage's mark, opened in the text: its note, to read, write or change,
// and clearing the mark. The note is written as the author pauses and when
// the popover closes.
import { useEffect, useRef, useState } from "react";
import { messageOf, note as noteProblem } from "../lib/diagnostics";
import { clearMark, noteMark } from "../lib/passageMarks";

/** Where something sits in the reader's scroller, in its content's pixels. */
export interface PopoverPlace {
  left: number;
  top: number;
  bottom: number;
  width: number;
}

/** Where a floating bar `width` wide goes for something at `place`: just under it, within `room`. */
export function placeBar(place: PopoverPlace, width: number, room: number): { top: number; left: number } {
  const left = Math.max(8, Math.min(room - width - 8, Math.round(place.left + place.width / 2 - width / 2)));
  return { top: Math.round(place.bottom + 10), left };
}

const SAVE_AFTER_MS = 600;

export function PassageMarkPopover(props: { markId: string; note: string | null; place: PopoverPlace; room: number; onClose: () => void }) {
  const { markId, place, room, onClose } = props;
  const [text, setText] = useState(props.note ?? "");
  const saved = useRef(props.note ?? "");
  const latest = useRef(text);
  latest.current = text;
  const pop = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);

  const save = () => {
    const now = latest.current;
    if (now.trim() === saved.current.trim()) return;
    saved.current = now;
    void noteMark(markId, now).catch((e: unknown) => noteProblem("error", "library", "Couldn't keep the note", messageOf(e)));
  };
  const saveRef = useRef(save);
  saveRef.current = save;

  // Written as the author pauses, and when the popover goes.
  useEffect(() => {
    const t = setTimeout(() => saveRef.current(), SAVE_AFTER_MS);
    return () => clearTimeout(t);
  }, [text]);
  useEffect(() => () => saveRef.current(), []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
      }
    };
    const onPointerDown = (e: PointerEvent) => {
      if (pop.current && e.target instanceof Node && pop.current.contains(e.target)) return;
      onClose();
    };
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("pointerdown", onPointerDown, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("pointerdown", onPointerDown, true);
    };
  }, [onClose]);

  const width = Math.min(340, room - 16);
  const at = placeBar(place, width, room);
  return (
    <div ref={pop} className="passage-popover" role="dialog" aria-label="Marked to revisit" style={{ top: at.top, left: at.left, width }}>
      <textarea
        ref={field}
        className="passage-note"
        value={text}
        placeholder="A note, if you like…"
        rows={3}
        onChange={(e) => setText(e.currentTarget.value)}
        onBlur={save}
      />
      <div className="passage-popover-actions">
        <button
          type="button"
          className="revisit-popover-btn quiet"
          title="Remove the mark and its note"
          onClick={() => {
            saved.current = latest.current;
            void clearMark(markId).catch((e: unknown) => noteProblem("error", "library", "Couldn't clear the mark", messageOf(e)));
            onClose();
          }}
        >
          Clear mark
        </button>
        <button type="button" className="revisit-popover-btn primary" onClick={onClose}>
          Done
        </button>
      </div>
    </div>
  );
}
