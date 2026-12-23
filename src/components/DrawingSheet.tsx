// ---------------------------------------------------------------------------
// A drawing's sheet (DRAW-1 to DRAW-6): its strokes as SVG, drawn on with a
// pen (or a mouse; a finger in full screen) and erased stroke by stroke, with
// undo and redo since it was opened. The same sheet shows in a page and full
// screen (`DrawingPage`); the decisions are in `drawingModel.ts`. Full screen
// on a Boox, the panel draws the pen's line itself (DRAW-9, `onyxPen.ts`).
// ---------------------------------------------------------------------------

import { memo, useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { addStroke, DRAWING_TABLES, eraseStrokes, loadStrokes, newStrokeId, outlineOf, restoreStrokes, takeHandedLine } from "../lib/drawing";
import { note } from "../lib/diagnostics";
import { glide, scrollMove, startScroll, type FingerScroll } from "../lib/fingerScroll";
import {
  argbOf,
  breadthAt,
  did,
  erasedAlong,
  isEraserEnd,
  layerPoints,
  layerRect,
  layerWidth,
  mapPoint,
  mayDraw,
  NO_HISTORY,
  PEN_WIDTHS,
  PENS,
  pressureOf,
  redo,
  SHEET_HEIGHT,
  SHEET_WIDTH,
  undo,
  type Affine,
  type Effect,
  type History,
  type PenWidth,
  type PixelRect,
  type Point,
  type Stroke,
} from "../lib/drawingModel";
import { putKeyboardAway } from "../lib/keyboard";
import { useTablesVersion } from "../lib/live";
import { beginPenLayer, penLayerAvailable, type PenLayer, type PenLayerSetup } from "../lib/onyxPen";
import { CollapseToggle } from "./CollapseToggle";
import { EraserIcon, RedoIcon, UndoIcon } from "./Icons";

const PEN_KEY = "drawing-pen";

export function savedPen(): PenWidth {
  try {
    const v = localStorage.getItem(PEN_KEY);
    return v === "fine" || v === "medium" || v === "broad" ? v : "medium";
  } catch {
    return "medium";
  }
}

/** The strokes already drawn: drawn again only when they change, not as the pen moves. */
const Strokes = memo(function Strokes(props: { strokes: readonly Stroke[]; hidden: ReadonlySet<string> }) {
  const paths = useMemo(() => props.strokes.map((s) => ({ id: s.id, d: outlineOf(s) })), [props.strokes]);
  return <g>{paths.map((p) => (props.hidden.has(p.id) ? null : <path key={p.id} d={p.d} data-stroke={p.id} />))}</g>;
});


/** How long after a pen stroke the page waits for the pen layer's stroke, before drawing the page's own. */
const LAYER_WAIT_MS = 800;
/** Strokes in a row the pen layer misses before the sheet draws by itself. */
const LAYER_MISSES = 3;

/** The sheet's transform from the screen to its units, now. */
function toSheetOf(svg: SVGSVGElement): Affine | null {
  const ctm = svg.getScreenCTM();
  if (!ctm) return null;
  const m = ctm.inverse();
  return { a: m.a, b: m.b, c: m.c, d: m.d, e: m.e, f: m.f };
}

/** What the pointer that's down is doing: drawing, erasing, or (a finger, in a page) scrolling. */
type Active =
  | {
      kind: "pen" | "eraser";
      pointer: number;
      /** From the screen to the sheet's units, and back (fixed while the pointer is down: nothing scrolls then). */
      toSheet: Affine;
      toScreen: Affine;
      points: Point[];
      last: { x: number; y: number };
      erased: string[];
      /** The ink drawn so far on the canvas, where the last segment ended (canvas pixels). */
      inkAt: { x: number; y: number } | null;
      /** While Boox's pen layer draws: how many of its strokes had come when this one began (the page's stroke stands in only if none comes). */
      shadow: number | null;
    }
  | ({ kind: "scroll" } & FingerScroll);

// Spec: DRAW-1, DRAW-2, DRAW-3, DRAW-4, DRAW-5, DRAW-6, DRAW-9, DRAW-10, DRAW-12, BLK-8
export function DrawingSheet(props: {
  /** The block's row id (`blk_…`). */
  blockId: string;
  /** In a page, or full screen (DRAW-6: which pointers draw). */
  where: "page" | "full";
  editable: boolean;
  /** Folded to one line (in a page): the sheet is kept, out of sight, so undo still reaches back when it's unfolded. */
  collapsed?: boolean;
  onToggleCollapsed?: () => void;
  /** Shown at the end of the tools (full screen's button, or Done). */
  toolsEnd?: ReactNode;
}) {
  const { blockId, where, editable, collapsed = false, onToggleCollapsed } = props;
  const version = useTablesVersion(DRAWING_TABLES);
  const [strokes, setStrokes] = useState<Stroke[]>([]);
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set());
  const [history, setHistory] = useState<History>(NO_HISTORY);
  const [tool, setTool] = useState<"pen" | "eraser">("pen");
  const [pen, setPen] = useState<PenWidth>(savedPen);
  const sheet = useRef<SVGSVGElement>(null);
  const paper = useRef<SVGRectElement>(null);
  const ink = useRef<HTMLCanvasElement>(null);
  const inkContext = useRef<CanvasRenderingContext2D | null>(null);
  const kinds = useRef(new Set<string>());
  const clip = `drawing-clip-${useId().replace(/:/g, "")}`;
  const stylusSeen = useRef(false);
  const active = useRef<Active | null>(null);
  const strokesRef = useRef(strokes);
  strokesRef.current = strokes;
  const hiddenRef = useRef(hidden);
  hiddenRef.current = hidden;
  const penRef = useRef(pen);
  penRef.current = pen;
  const toolRef = useRef(tool);
  toolRef.current = tool;
  /** Boox's pen layer, while it draws over this sheet (DRAW-9). */
  const layer = useRef<PenLayer | null>(null);
  const layerLimit = useRef<PixelRect | null>(null);
  const rawOn = useRef(false);
  const layerStrokes = useRef(0);
  const layerMisses = useRef(0);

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

  /** A point of a pointer event, in the sheet's units. */
  const at = (
    toSheet: Affine,
    e: {
      clientX: number;
      clientY: number;
      pointerType: string;
      pressure: number;
    },
  ): Point => {
    const pt = mapPoint(toSheet, e.clientX, e.clientY);
    return { x: pt.x, y: pt.y, p: pressureOf(e.pointerType, e.pressure) };
  };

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

  // The editor around it doesn't take a press on the sheet for a click on the block.
  useEffect(() => {
    const el = sheet.current;
    if (!el || !editable) return;
    const own = (e: MouseEvent) => e.stopPropagation();
    el.addEventListener("mousedown", own);
    return () => el.removeEventListener("mousedown", own);
  }, [editable]);

  // Spec: DRAW-2, DRAW-3
  /** Keeps a stroke drawn: shown at once, undoable, written. */
  const commitStroke = (points: Point[], width: number) => {
    const stroke: Stroke = { id: newStrokeId(), points, width };
    setStrokes((s) => [...s, stroke]);
    setHistory((h) => did(h, { kind: "drew", id: stroke.id }));
    void addStroke(blockId, stroke);
  };
  const commitRef = useRef(commitStroke);
  commitRef.current = commitStroke;

  // Spec: DRAW-10
  // A drawing made of a line drawn below the page's end keeps that line.
  useEffect(() => {
    const line = takeHandedLine(blockId);
    if (line) commitRef.current(line, PEN_WIDTHS[penRef.current]);
  }, [blockId]);

  // Spec: DRAW-9
  /** Where and how the pen layer draws, as the sheet shows now; none when the paper doesn't show. */
  const layerSetup = (): PenLayerSetup | null => {
    const svg = sheet.current;
    const rect = paper.current;
    if (!svg || !rect) return null;
    const box = rect.getBoundingClientRect();
    const ratio = window.devicePixelRatio || 1;
    const limit = layerRect(box, { width: window.innerWidth, height: window.innerHeight }, ratio);
    if (!limit) return null;
    layerLimit.current = limit;
    return {
      limit,
      exclude: [],
      strokeWidth: layerWidth(penRef.current, box.width, ratio),
      color: argbOf(getComputedStyle(svg).color),
      enabled: toolRef.current === "pen",
    };
  };
  const layerSetupRef = useRef(layerSetup);
  layerSetupRef.current = layerSetup;

  // Spec: DRAW-9
  /** The pen layer's points as the sheet's. */
  const fromLayer = (flat: number[]): Point[] => {
    const svg = sheet.current;
    const l = layer.current;
    const limit = layerLimit.current;
    if (!svg || !l || !limit) return [];
    const toSheet = toSheetOf(svg);
    if (!toSheet) return [];
    return layerPoints(flat, window.devicePixelRatio || 1, l.offset, limit).map((pt) => ({ ...mapPoint(toSheet, pt.x, pt.y), p: pt.p }));
  };
  const fromLayerRef = useRef(fromLayer);
  fromLayerRef.current = fromLayer;

  // Spec: DRAW-9
  // Full screen on a Boox, the panel draws the pen's line; each stroke comes here as the pen lifts.
  useEffect(() => {
    if (where !== "full" || !editable) return;
    let live = true;
    let first = true;
    void penLayerAvailable().then(async (ok) => {
      const setup = ok && live ? layerSetupRef.current() : null;
      if (!setup) return;
      const l = await beginPenLayer(setup, {
        begin: () => undefined,
        stroke: (flat) => {
          const points = fromLayerRef.current(flat);
          if (first) {
            first = false;
            note("info", "drawing", "The first stroke from Boox's pen layer", `${flat.slice(0, 3).join(", ")} → ${JSON.stringify(points[0] ?? null)}, limit ${JSON.stringify(layerLimit.current)}`);
          }
          if (points.length === 0) return;
          layerStrokes.current += 1;
          layerMisses.current = 0;
          commitRef.current(points, PEN_WIDTHS[penRef.current]);
        },
        erase: (flat) => {
          // Spec: DRAW-4
          const points = fromLayerRef.current(flat);
          const erased: string[] = [];
          for (let i = 0; i < points.length; i++) {
            const to = points[i];
            const from = points[i - 1] ?? to;
            if (!to || !from) continue;
            const visible = strokesRef.current.filter((s) => !hiddenRef.current.has(s.id) && !erased.includes(s.id));
            erased.push(...erasedAlong(visible, from, to));
          }
          if (erased.length === 0) return;
          setHidden((h) => new Set([...h, ...erased]));
          setHistory((h) => did(h, { kind: "erased", ids: erased }));
          void eraseStrokes(erased);
        },
        state: (on) => {
          rawOn.current = on;
        },
      });
      if (!l) return;
      if (!live) void l.end();
      else layer.current = l;
    });
    return () => {
      live = false;
      rawOn.current = false;
      const l = layer.current;
      layer.current = null;
      if (l) void l.end();
    };
  }, [where, editable]);

  // Spec: DRAW-9
  // The pen layer follows the pen and tool picked (the eraser is the page's), and the sheet's place.
  useEffect(() => {
    const send = () => {
      const l = layer.current;
      const setup = layerSetupRef.current();
      if (l && setup) void l.update(setup);
    };
    send();
    const svg = sheet.current;
    if (!svg || where !== "full") return;
    // The sheet's size, and the tools' above it (they move it when they change).
    const watch = new ResizeObserver(send);
    watch.observe(svg);
    const tools = svg.closest(".drawing")?.querySelector(".drawing-tools");
    if (tools) watch.observe(tools);
    window.addEventListener("resize", send);
    return () => {
      watch.disconnect();
      window.removeEventListener("resize", send);
    };
  }, [pen, tool, where]);

  // Spec: DRAW-9
  // Once the sheet shows what changed (two frames), the panel may show it in place of its own line.
  useEffect(() => {
    if (!layer.current) return;
    requestAnimationFrame(() => requestAnimationFrame(() => layer.current?.refresh()));
  }, [strokes, hidden]);

  // Spec: DRAW-3
  /**
   * The ink canvas, over the sheet, sized to it: the stroke being drawn is
   * drawn there as the pen moves, a segment at a time, straight from the
   * pointer's events (no rendering in between), and becomes the stroke's
   * outline in the sheet when the pen lifts.
   */
  const inkReady = (): CanvasRenderingContext2D | null => {
    const canvas = ink.current;
    const svg = sheet.current;
    if (!canvas || !svg) return null;
    const box = canvas.getBoundingClientRect();
    const ratio = window.devicePixelRatio || 1;
    const w = Math.round(box.width * ratio);
    const h = Math.round(box.height * ratio);
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    inkContext.current ??= canvas.getContext("2d", { desynchronized: true });
    const ctx = inkContext.current;
    if (!ctx) return null;
    ctx.setTransform(ratio, 0, 0, ratio, -box.left * ratio, -box.top * ratio);
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.strokeStyle = getComputedStyle(svg).color;
    ctx.fillStyle = ctx.strokeStyle;
    return ctx;
  };

  const clearInk = () => {
    const canvas = ink.current;
    const ctx = inkContext.current;
    if (!canvas || !ctx) return;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
  };

  /** Draws the stroke on from where its ink ends, through `client` points (screen coordinates, with their pressure). */
  const inkOn = (a: Extract<Active, { kind: "pen" | "eraser" }>, client: { x: number; y: number; p: number }[]) => {
    const ctx = inkContext.current;
    if (!ctx) return;
    // Sheet units to screen pixels.
    const scale = Math.hypot(a.toScreen.a, a.toScreen.b);
    const width = PEN_WIDTHS[pen];
    for (const pt of client) {
      const from = a.inkAt ?? pt;
      ctx.lineWidth = Math.max(0.5, breadthAt(width, pt.p) * scale);
      ctx.beginPath();
      ctx.moveTo(from.x, from.y);
      ctx.lineTo(pt.x, pt.y);
      ctx.stroke();
      a.inkAt = { x: pt.x, y: pt.y };
    }
  };

  const onPointerDown = (e: React.PointerEvent<SVGSVGElement>) => {
    if (!editable || active.current || (e.pointerType === "mouse" && e.button !== 0 && e.button !== 5)) return;
    const svg = e.currentTarget;
    if (!kinds.current.has(e.pointerType)) {
      kinds.current.add(e.pointerType);
      note("info", "drawing", `A ${e.pointerType} on a drawing (${where === "full" ? "full screen" : "in a page"})`, `pressure ${e.pressure}, buttons ${e.buttons}`);
    }
    // Spec: DRAW-6
    // In a page a finger scrolls the page past the sheet (the sheet takes every touch itself, so a pen is never taken for a scroll).
    if (!mayDraw(e.pointerType, where, stylusSeen.current)) {
      if (where === "page" && e.pointerType === "touch") {
        svg.setPointerCapture(e.pointerId);
        active.current = { kind: "scroll", ...startScroll(svg, e) };
      }
      return;
    }
    if (e.pointerType === "pen") stylusSeen.current = true;
    e.preventDefault();
    e.stopPropagation();
    svg.setPointerCapture(e.pointerId);
    const ctm = svg.getScreenCTM();
    if (!ctm) return;
    const toScreen: Affine = {
      a: ctm.a,
      b: ctm.b,
      c: ctm.c,
      d: ctm.d,
      e: ctm.e,
      f: ctm.f,
    };
    const inverse = ctm.inverse();
    const toSheet: Affine = {
      a: inverse.a,
      b: inverse.b,
      c: inverse.c,
      d: inverse.d,
      e: inverse.e,
      f: inverse.f,
    };
    const pt = at(toSheet, e);
    const erasing = tool === "eraser" || isEraserEnd(e.pointerType, e.button, e.buttons);
    // Spec: DRAW-9
    // While the panel draws the pen's line, the page only keeps the stroke in case the panel's doesn't come.
    const shadow = !erasing && e.pointerType === "pen" && layer.current && rawOn.current ? layerStrokes.current : null;
    const a: Active = {
      kind: erasing ? "eraser" : "pen",
      pointer: e.pointerId,
      toSheet,
      toScreen,
      points: [pt],
      last: pt,
      erased: [],
      inkAt: null,
      shadow,
    };
    active.current = a;
    if (erasing) eraseAt(a, pt);
    else if (shadow === null && inkReady()) inkOn(a, [{ x: e.clientX, y: e.clientY, p: pt.p }]);
  };

  /** Hides the strokes the eraser touched moving to `pt`. */
  const eraseAt = (a: Extract<Active, { kind: "pen" | "eraser" }>, pt: { x: number; y: number }) => {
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
    if (a.kind === "scroll") {
      scrollMove(a, e);
      return;
    }
    e.preventDefault();
    // Every point the pointer passed since the last event, not only where it is now.
    const events = typeof e.nativeEvent.getCoalescedEvents === "function" ? e.nativeEvent.getCoalescedEvents() : [];
    const passed = events.length > 0 ? events : [e.nativeEvent];
    const points = passed.map((ev) => at(a.toSheet, ev));
    if (a.kind === "eraser") {
      for (const pt of points) eraseAt(a, pt);
      return;
    }
    a.points.push(...points);
    if (a.shadow !== null) return;
    inkOn(
      a,
      passed.map((ev, i) => ({
        x: ev.clientX,
        y: ev.clientY,
        p: points[i]?.p ?? 0.5,
      })),
    );
  };

  const onPointerUp = (e: React.PointerEvent<SVGSVGElement>) => {
    const a = active.current;
    if (!a || a.pointer !== e.pointerId) return;
    active.current = null;
    if (a.kind === "scroll") {
      if (e.type === "pointerup") glide(a, () => active.current !== null);
      return;
    }
    if (e.type === "pointercancel") note("warning", "drawing", "The system took a stroke away from the drawing as it was drawn", `${a.kind}, ${a.points.length} points`);
    if (a.kind === "eraser") {
      // Spec: DRAW-4
      if (a.erased.length === 0) return;
      setHistory((h) => did(h, { kind: "erased", ids: a.erased }));
      void eraseStrokes(a.erased);
      return;
    }
    const width = PEN_WIDTHS[pen];
    if (a.shadow !== null) {
      // Spec: DRAW-9
      // The panel's stroke stands; if none comes, the page's does, and after a few misses in a row the sheet draws by itself.
      const since = a.shadow;
      window.setTimeout(() => {
        if (layerStrokes.current > since) return;
        commitRef.current(a.points, width);
        layerMisses.current += 1;
        note("warning", "drawing", "Boox's pen layer gave no stroke; the page's was kept", `${a.points.length} points, ${layerMisses.current} in a row`);
        if (layerMisses.current >= LAYER_MISSES && layer.current) {
          const l = layer.current;
          layer.current = null;
          rawOn.current = false;
          note("warning", "drawing", "Boox's pen layer stopped: the sheet draws by itself");
          void l.end();
        }
      }, LAYER_WAIT_MS);
      return;
    }
    // Spec: DRAW-2, DRAW-3
    // What was drawn stays, also when the system ended the stroke early.
    commitStroke(a.points, width);
    // The ink gives way to the stroke once the sheet has drawn it (two frames: never a moment with neither).
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        if (!active.current) clearInk();
      }),
    );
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

  // Spec: DRAW-12
  // Touched, or a pen hovering over it, the drawing takes the focus from text: a keyboard that writes by hand would take the pen's line.
  const keyboardAway = (e: React.PointerEvent) => {
    if (editable && (e.type === "pointerdown" || e.pointerType === "pen")) putKeyboardAway();
  };

  const shown = strokes.length - hidden.size;
  const fold = onToggleCollapsed ? (
    <CollapseToggle
      what="drawing"
      collapsed={collapsed}
      onToggle={onToggleCollapsed}
      title="Drawing"
      meta={shown > 0 ? `${shown} ${shown === 1 ? "stroke" : "strokes"}` : "Empty"}
    />
  ) : null;

  return (
    <div className={`drawing drawing-${where}${collapsed ? " collapsed" : ""}`} onPointerDownCapture={keyboardAway} onPointerEnter={keyboardAway}>
      {collapsed ? (
        <div className="drawing-tools">
          {fold}
          {props.toolsEnd}
        </div>
      ) : editable ? (
        <div className="drawing-tools" role="toolbar" aria-label="Drawing tools">
          {fold}
          {PENS.map((w) => (
            <button key={w} type="button" className="drawing-tool drawing-pen" aria-label={`Pen, ${w}`} aria-pressed={tool === "pen" && pen === w} onClick={() => pickPen(w)}>
              <span
                className="drawing-pen-dot"
                style={{
                  width: 3 + PEN_WIDTHS[w] / 1.5,
                  height: 3 + PEN_WIDTHS[w] / 1.5,
                }}
              />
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
        <div className="drawing-tools">
          {fold}
          {props.toolsEnd}
        </div>
      ) : null}
      <div className="drawing-surface" hidden={collapsed}>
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
          <rect ref={paper} className="drawing-paper" width={SHEET_WIDTH} height={SHEET_HEIGHT} />
          <g clipPath={`url(#${clip})`}>
            <Strokes strokes={strokes} hidden={hidden} />
          </g>
        </svg>
        <canvas ref={ink} className="drawing-ink" aria-hidden />
      </div>
    </div>
  );
}
