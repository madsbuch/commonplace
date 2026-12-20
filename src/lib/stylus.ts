// ---------------------------------------------------------------------------
// Whether a stylus has been used on this device (DRAW-10, DRAW-11): seen once
// in any pointer event, kept per device (localStorage), so a page offers to
// draw from then on, also after the app starts again.
// ---------------------------------------------------------------------------

import { useSyncExternalStore } from "react";

const KEY = "commonplace.stylus";
const listeners = new Set<() => void>();
let seen = (() => {
  try {
    return localStorage.getItem(KEY) === "1";
  } catch {
    return false;
  }
})();
let watching = false;

// Spec: DRAW-10, DRAW-11
/** Watches for a stylus from the start, wherever it's first used. */
export function watchStylus(): void {
  if (watching || seen) return;
  watching = true;
  const onPointer = (e: PointerEvent) => {
    if (e.pointerType !== "pen") return;
    document.removeEventListener("pointerdown", onPointer, true);
    seen = true;
    try {
      localStorage.setItem(KEY, "1");
    } catch {
      // Known for this sitting only.
    }
    for (const l of listeners) l();
  };
  document.addEventListener("pointerdown", onPointer, true);
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

// Spec: DRAW-10, DRAW-11
/** Whether a stylus has been used on this device, live. */
export function useStylusSeen(): boolean {
  watchStylus();
  return useSyncExternalStore(subscribe, () => seen);
}
