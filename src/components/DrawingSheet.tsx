// ---------------------------------------------------------------------------
// A drawing's sheet (DRAW-1 to DRAW-6): its strokes as SVG, drawn on with a
// pen (or a mouse; a finger in full screen) and erased stroke by stroke, with
// undo and redo since it was opened. The same sheet shows in a page and full
// screen (`DrawingPage`); the decisions are in `drawingModel.ts`.
// ---------------------------------------------------------------------------

import { memo, useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { addStroke, DRAWING_TABLES, eraseStrokes, loadStrokes, newStrokeId, restoreStrokes } from "../lib/drawing";
import {
  did,
  erasedAlong,
  isEraserEnd,
  mayDraw,
  NO_HISTORY,
  PEN_WIDTHS,
  PENS,
  pressureOf,
  redo,
  SHEET_HEIGHT,
  SHEET_WIDTH,
  strokePath,
  undo,
  type Effect,
  type History,
  type PenWidth,
  type Point,
  type Stroke,
} from "../lib/drawingModel";
import { useTablesVersion } from "../lib/live";
import { EraserIcon, RedoIcon, UndoIcon } from "./Icons";

const PEN_KEY = "drawing-pen";

function savedPen(): PenWidth {
  try {
    const v = localStorage.getItem(PEN_KEY);
    return v === "fine" || v === "medium" || v === "broad" ? v : "medium";
  } catch {
    return "medium";
  }
}

/** The strokes already drawn: drawn again only when they change, not as the pen moves. */
const Strokes = memo(function Strokes(props: { strokes: readonly Stroke[]; hidden: ReadonlySet<string> }) {
  const paths = useMemo(() => props.strokes.map((s) => ({ id: s.id, d: strokePath(s.points, s.width) })), [props.strokes]);
  return (
    <g>
      {paths.map((p) => (props.hidden.has(p.id) ? null : <path key={p.id} d={p.d} data-stroke={p.id} />))}
    </g>
  );
});

/** Whether a touch is a stylus's (Chrome says so of each touch; elsewhere nothing is). */
function isStylus(t: Touch): boolean {
  return "touchType" in t && t.touchType === "stylus";
}

// Spec: DRAW-1, DRAW-2, DRAW-3, DRAW-4, DRAW-5, DRAW-6
export function DrawingSheet(props: {
  /** The block's row id (`blk_…`). */
  blockId: string;
  /** In a page, or full screen (DRAW-6: which pointers draw). */
  where: "page" | "full";
  editable: boolean;
  /** Shown at the end of the tools (full screen's button, or Done). */
  toolsEnd?: ReactNode;
}) {
  const { blockId, where, editable } = props;
  const version = useTablesVersion(DRAWING_TABLES);
  const [strokes, setStrokes] = useState<Stroke[]>([]);
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set());
  const [history, setHistory] = useState<History>(NO_HISTORY);
  const [tool, setTool] = useState<"pen" | "eraser">("pen");
  const [pen, setPen] = useState<PenWidth>(savedPen);
  const [live, setLive] = useState<string>("");
  const sheet = useRef<SVGSVGElement>(null);
  const clip = `drawing-clip-${useId().replace(/:/g, "")}`;
  const stylusSeen = useRef(false);
  /** What the pointer that's down is doing. */
  const active = useRef<{ pointer: number; erasing: boolean; points: Point[]; last: { x: number; y: number }; erased: string[] } | null>(null);
  const frame = useRef(0);
  const strokesRef = useRef(strokes);
  strokesRef.current = strokes;
  const hiddenRef = useRef(hidden);
  hiddenRef.current = hidden;

  // Spec: DRAW-2
  // What's in the database, again whenever it changes (here, or another device's strokes arriving).
  useEffect(() => {
    let live = true;
    void loadStrokes(blockId).then((s) => {
      if (!live) return;
      setStrokes(s);
      // What's hidden while being erased stays hidden until the database says it's gone.
      setHidden((h) => (h.size === 0 ? h : new Set([...h].filter((id) => s.some((x) => x.id === id)))));
    });
    return () => {
      live = false;
    };
  }, [blockId, version]);

  /** A point of a pointer event, in the sheet's units (wherever the sheet sits in its box). */
  const at = useCallback((e: { clientX: number; clientY: number; pointerType: string; pressure: number }): Point => {
    const p = pressureOf(e.pointerType, e.pressure);
    const ctm = sheet.current?.getScreenCTM();
    if (!ctm) return { x: e.clientX, y: e.clientY, p };
    const pt = new DOMPoint(e.clientX, e.clientY).matrixTransform(ctm.inverse());
    return { x: pt.x, y: pt.y, p };
  }, []);

  const apply = useCallback((effect: Effect) => {
    if (effect.erase.length > 0) {
      setHidden((h) => new Set([...h, ...effect.erase]));
      void eraseStrokes(effect.erase);
    }
    if (effect.restore.length > 0) {
      setHidden((h) => new Set([...h].filter((id) => !effect.restore.includes(id))));
      void restoreStrokes(effect.restore);
    }
  }, []);

  // Spec: DRAW-5
  const onUndo = useCallback(() => {
    const r = undo(history);
    if (!r) return;
    setHistory(r.history);
    apply(r.effect);
  }, [history, apply]);
  const onRedo = useCallback(() => {
    const r = redo(history);
    if (!r) return;
    setHistory(r.history);
    apply(r.effect);
  }, [history, apply]);

  // Ctrl/⌘+Z and Ctrl/⌘+Shift+Z (or +Y) in full screen, where no editor takes them.
  useEffect(() => {
    if (where !== "full" || !editable) return;
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey)) return;
      const k = e.key.toLowerCase();
      if (k === "z" && !e.shiftKey) {
        e.preventDefault();
        onUndo();
      } else if ((k === "z" && e.shiftKey) || k === "y") {
        e.preventDefault();
        onRedo();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [where, editable, onUndo, onRedo]);

  // Spec: DRAW-6
  // A stylus on the sheet never scrolls the page: its touches are kept from the browser (its pointer events still come).
  useEffect(() => {
    const el = sheet.current;
    if (!el || !editable) return;
    const keep = (e: TouchEvent) => {
      if (Array.from(e.changedTouches).some(isStylus) && e.cancelable) e.preventDefault();
    };
    // Nor does the editor around it take a press on the sheet for a click on the block.
    const own = (e: MouseEvent) => e.stopPropagation();
    el.addEventListener("touchstart", keep, { passive: false });
    el.addEventListener("touchmove", keep, { passive: false });
    el.addEventListener("mousedown", own);
    return () => {
      el.removeEventListener("touchstart", keep);
      el.removeEventListener("touchmove", keep);
      el.removeEventListener("mousedown", own);
    };
  }, [editable]);

  const drawLive = () => {
    if (frame.current) return;
    frame.current = requestAnimationFrame(() => {
      frame.current = 0;
      const a = active.current;
      setLive(a && !a.erasing ? strokePath(a.points, PEN_WIDTHS[pen]) : "");
    });
  };

  const onPointerDown = (e: React.PointerEvent<SVGSVGElement>) => {
    if (!editable || active.current || (e.pointerType === "mouse" && e.button !== 0 && e.button !== 5)) return;
    if (!mayDraw(e.pointerType, where, stylusSeen.current)) return;
    if (e.pointerType === "pen") stylusSeen.current = true;
    e.preventDefault();
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    const pt = at(e);
    const erasing = tool === "eraser" || isEraserEnd(e.pointerType, e.button, e.buttons);
    active.current = { pointer: e.pointerId, erasing, points: [pt], last: pt, erased: [] };
    if (erasing) eraseAt(pt);
    else drawLive();
  };

  /** Hides the strokes the eraser touched moving to `pt`. */
  const eraseAt = (pt: { x: number; y: number }) => {
    const a = active.current;
    if (!a) return;
    const visible = strokesRef.current.filter((s) => !hiddenRef.current.has(s.id) && !a.erased.includes(s.id));
    const touched = erasedAlong(visible, a.last, pt);
    a.last = pt;
    if (touched.length === 0) return;
    a.erased.push(...touched);
    setHidden((h) => new Set([...h, ...touched]));
  };

  const onPointerMove = (e: React.PointerEvent<SVGSVGElement>) => {
    const a = active.current;
    if (!a || a.pointer !== e.pointerId) return;
    e.preventDefault();
    // Every point the pointer passed since the last event, not only where it is now.
    const events = typeof e.nativeEvent.getCoalescedEvents === "function" ? e.nativeEvent.getCoalescedEvents() : [];
    const points = (events.length > 0 ? events : [e.nativeEvent]).map((ev) => at(ev));
    if (a.erasing) for (const pt of points) eraseAt(pt);
    else {
      a.points.push(...points);
      drawLive();
    }
  };

  const onPointerUp = (e: React.PointerEvent<SVGSVGElement>) => {
    const a = active.current;
    if (!a || a.pointer !== e.pointerId) return;
    active.current = null;
    setLive("");
    if (a.erasing) {
      // Spec: DRAW-4
      if (a.erased.length === 0) return;
      setHistory((h) => did(h, { kind: "erased", ids: a.erased }));
      void eraseStrokes(a.erased);
      return;
    }
    // Spec: DRAW-2, DRAW-3
    if (e.type === "pointercancel" && a.points.length < 2) return;
    const stroke: Stroke = { id: newStrokeId(), points: a.points, width: PEN_WIDTHS[pen] };
    setStrokes((s) => [...s, stroke]);
    setHistory((h) => did(h, { kind: "drew", id: stroke.id }));
    void addStroke(blockId, stroke);
  };

  const pickPen = (w: PenWidth) => {
    setTool("pen");
    setPen(w);
    try {
      localStorage.setItem(PEN_KEY, w);
    } catch {
      // Kept for this sitting only.
    }
  };

  return (
    <div className={`drawing drawing-${where}`}>
      {editable ? (
        <div className="drawing-tools" role="toolbar" aria-label="Drawing tools">
          {PENS.map((w) => (
            <button
              key={w}
              type="button"
              className="drawing-tool drawing-pen"
              aria-label={`Pen, ${w}`}
              aria-pressed={tool === "pen" && pen === w}
              onClick={() => pickPen(w)}
            >
              <span className="drawing-pen-dot" style={{ width: 3 + PEN_WIDTHS[w] / 1.5, height: 3 + PEN_WIDTHS[w] / 1.5 }} />
            </button>
          ))}
          <button type="button" className="drawing-tool" aria-label="Eraser" aria-pressed={tool === "eraser"} onClick={() => setTool("eraser")}>
            <EraserIcon />
          </button>
          <span className="drawing-tools-gap" />
          <button type="button" className="drawing-tool" aria-label="Undo" disabled={history.done.length === 0} onClick={onUndo}>
            <UndoIcon />
          </button>
          <button type="button" className="drawing-tool" aria-label="Redo" disabled={history.undone.length === 0} onClick={onRedo}>
            <RedoIcon />
          </button>
          {props.toolsEnd}
        </div>
      ) : props.toolsEnd ? (
        <div className="drawing-tools">{props.toolsEnd}</div>
      ) : null}
      <svg
        ref={sheet}
        className={editable ? `drawing-sheet${tool === "eraser" ? " erasing" : ""}` : "drawing-sheet"}
        viewBox={`0 0 ${SHEET_WIDTH} ${SHEET_HEIGHT}`}
        role="img"
        aria-label="Drawing"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
      >
        <clipPath id={clip}>
          <rect width={SHEET_WIDTH} height={SHEET_HEIGHT} />
        </clipPath>
        <rect className="drawing-paper" width={SHEET_WIDTH} height={SHEET_HEIGHT} />
        <g clipPath={`url(#${clip})`}>
          <Strokes strokes={strokes} hidden={hidden} />
          {live ? <path d={live} className="drawing-live" /> : null}
        </g>
      </svg>
    </div>
  );
}
