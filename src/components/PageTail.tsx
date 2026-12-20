// ---------------------------------------------------------------------------
// The space below a page's last block, on a device a stylus has been used on
// and in the e-ink theme (DRAW-10, DRAW-11): a line drawn there with the pen
// becomes a drawing block at the page's end, holding it, and a button adds
// an empty one. Nothing there takes text, and touching it puts the keyboard
// away (DRAW-12). A finger scrolls the page (in code: the space takes every
// touch, so a pen is never taken for a scroll), and a mouse does nothing.
// ---------------------------------------------------------------------------

import { useRef } from "react";
import { note } from "../lib/diagnostics";
import { breadthAt, lineLength, lineOnSheet, PEN_WIDTHS, pressureOf, SHEET_WIDTH, TAP_MOST, type Point } from "../lib/drawingModel";
import { glide, scrollMove, startScroll, type FingerScroll } from "../lib/fingerScroll";
import { putKeyboardAway } from "../lib/keyboard";
import { savedPen } from "./DrawingSheet";
import { DrawIcon } from "./Icons";

type Active = { kind: "pen"; pointer: number; points: { x: number; y: number; p: number }[] } | ({ kind: "scroll" } & FingerScroll);

// Spec: DRAW-10, DRAW-11, DRAW-12
export function PageTail(props: {
  /** A drawing at the page's end: with the line drawn here (in the sheet's units), or empty. */
  onDrawing: (line: Point[] | null) => void;
}) {
  const area = useRef<HTMLDivElement>(null);
  const ink = useRef<HTMLCanvasElement>(null);
  const active = useRef<Active | null>(null);

  /** The ink canvas over the space, sized to it, drawing in screen coordinates. */
  const inkContext = (): CanvasRenderingContext2D | null => {
    const canvas = ink.current;
    if (!canvas) return null;
    const box = canvas.getBoundingClientRect();
    const ratio = window.devicePixelRatio || 1;
    const w = Math.round(box.width * ratio);
    const h = Math.round(box.height * ratio);
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    const ctx = canvas.getContext("2d", { desynchronized: true });
    if (!ctx) return null;
    ctx.setTransform(ratio, 0, 0, ratio, -box.left * ratio, -box.top * ratio);
    ctx.lineCap = "round";
    ctx.strokeStyle = getComputedStyle(canvas).color;
    return ctx;
  };

  const clearInk = () => {
    const canvas = ink.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
  };

  /** Draws the line on through `points`, as broad as the sheet will draw it. */
  const inkOn = (from: { x: number; y: number }, points: { x: number; y: number; p: number }[]) => {
    const ctx = inkContext();
    const width = area.current?.getBoundingClientRect().width ?? 0;
    if (!ctx || width <= 0) return;
    let at = from;
    for (const pt of points) {
      ctx.lineWidth = Math.max(0.5, (breadthAt(PEN_WIDTHS[savedPen()], pt.p) * width) / SHEET_WIDTH);
      ctx.beginPath();
      ctx.moveTo(at.x, at.y);
      ctx.lineTo(pt.x, pt.y);
      ctx.stroke();
      at = pt;
    }
  };

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    // Spec: DRAW-12
    putKeyboardAway();
    if (active.current || (e.target instanceof Element && e.target.closest("button"))) return;
    if (e.pointerType === "touch") {
      e.currentTarget.setPointerCapture(e.pointerId);
      active.current = { kind: "scroll", ...startScroll(e.currentTarget, e) };
      return;
    }
    if (e.pointerType !== "pen") return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    const pt = { x: e.clientX, y: e.clientY, p: pressureOf(e.pointerType, e.pressure) };
    active.current = { kind: "pen", pointer: e.pointerId, points: [pt] };
    inkOn(pt, [pt]);
  };

  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const a = active.current;
    if (!a || a.pointer !== e.pointerId) return;
    if (a.kind === "scroll") {
      scrollMove(a, e);
      return;
    }
    e.preventDefault();
    const events = typeof e.nativeEvent.getCoalescedEvents === "function" ? e.nativeEvent.getCoalescedEvents() : [];
    const passed = (events.length > 0 ? events : [e.nativeEvent]).map((ev) => ({ x: ev.clientX, y: ev.clientY, p: pressureOf("pen", ev.pressure) }));
    const last = a.points[a.points.length - 1] ?? passed[0];
    a.points.push(...passed);
    if (last) inkOn(last, passed);
  };

  const onPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    const a = active.current;
    if (!a || a.pointer !== e.pointerId) return;
    active.current = null;
    if (a.kind === "scroll") {
      if (e.type === "pointerup") glide(a, () => active.current !== null);
      return;
    }
    // Spec: DRAW-10
    // A line (not a tap) becomes a drawing, kept where it was drawn; the ink gives way once the sheet shows it.
    const box = area.current?.getBoundingClientRect();
    if (box && lineLength(a.points) >= TAP_MOST) {
      if (e.type === "pointercancel") note("warning", "drawing", "The system took a line below a page's end away as it was drawn", `${a.points.length} points`);
      props.onDrawing(lineOnSheet(a.points, box));
    }
    requestAnimationFrame(() => requestAnimationFrame(clearInk));
  };

  return (
    <div
      className="page-tail"
      // Spec: DRAW-12
      // A pen hovering here puts the keyboard away before it touches: a keyboard that writes by hand would take its line.
      onPointerEnter={(e) => {
        if (e.pointerType === "pen") putKeyboardAway();
      }}
      onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerUp} onPointerCancel={onPointerUp}>
      <div ref={area} className="page-tail-area">
        <button type="button" className="page-tail-add" onClick={() => {
            putKeyboardAway();
            props.onDrawing(null);
          }}>
          <DrawIcon />
          Drawing
        </button>
      </div>
      <canvas ref={ink} className="page-tail-ink" aria-hidden />
    </div>
  );
}
