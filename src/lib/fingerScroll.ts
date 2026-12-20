// ---------------------------------------------------------------------------
// Scrolling a page by a finger in code, where a surface takes every touch for
// itself (`touch-action: none`) so that a pen is never taken for a scroll:
// a drawing's sheet in a page (DRAW-6), and the space below a page's last
// block where a pen starts a drawing (DRAW-10).
// ---------------------------------------------------------------------------

/** What scrolls `el`'s page: the nearest ancestor that scrolls up and down, else the document. */
export function scrollerOf(el: Element): Element {
  for (let p = el.parentElement; p; p = p.parentElement) {
    const y = getComputedStyle(p).overflowY;
    if ((y === "auto" || y === "scroll") && p.scrollHeight > p.clientHeight) return p;
  }
  return document.scrollingElement ?? document.documentElement;
}

const isEink = () => document.documentElement.dataset["theme"] === "eink";

/** A finger scrolling: where it was, and how fast it went (pixels a millisecond). */
export interface FingerScroll {
  pointer: number;
  scroller: Element;
  y: number;
  t: number;
  speed: number;
}

export function startScroll(el: Element, e: { pointerId: number; clientY: number; timeStamp: number }): FingerScroll {
  return { pointer: e.pointerId, scroller: scrollerOf(el), y: e.clientY, t: e.timeStamp, speed: 0 };
}

/** Scrolls by the finger's move since the last. */
export function scrollMove(s: FingerScroll, e: { clientY: number; timeStamp: number }): void {
  const dy = e.clientY - s.y;
  const dt = Math.max(1, e.timeStamp - s.t);
  s.scroller.scrollTop -= dy;
  s.speed = 0.8 * (dy / dt) + 0.2 * s.speed;
  s.y = e.clientY;
  s.t = e.timeStamp;
}

/** Lets a finger's scroll run on a little after it lifts (not on e-ink, where nothing moves by itself), until `stopped`. */
export function glide(s: FingerScroll, stopped: () => boolean): void {
  if (isEink() || Math.abs(s.speed) < 0.2) return;
  let v = s.speed;
  let last = performance.now();
  const step = (now: number) => {
    const dt = now - last;
    last = now;
    s.scroller.scrollTop -= v * dt;
    v *= Math.pow(0.995, dt);
    if (Math.abs(v) > 0.02 && !stopped()) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}
