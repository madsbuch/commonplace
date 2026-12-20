// ---------------------------------------------------------------------------
// Putting the keyboard away where the pen draws (DRAW-12). A Boox's keyboard
// writes by hand: while it's up (the page's text has the focus), it takes the
// pen anywhere on the screen for text, and a drawing never gets the line. So
// a drawing, the space below a page's end and a full-screen drawing take the
// focus from whatever holds text when touched (or, a pen hovering, before),
// and on a Boox the keyboard is told to go too.
// ---------------------------------------------------------------------------

import { invoke } from "@tauri-apps/api/core";
import { penLayerAvailable } from "./onyxPen";

/** Whether the element with the focus takes text, so the keyboard is up for it. */
function textHasFocus(): HTMLElement | null {
  const el = document.activeElement;
  if (!(el instanceof HTMLElement)) return null;
  return el.isContentEditable || el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement ? el : null;
}

// Spec: DRAW-12
/** Takes the focus from text, and on a Boox puts the keyboard away. Does nothing when no text has the focus. */
export function putKeyboardAway(): void {
  const el = textHasFocus();
  if (!el) return;
  el.blur();
  window.getSelection()?.removeAllRanges();
  void penLayerAvailable().then((boox) => {
    if (boox) void invoke("plugin:onyx-pen|keyboard_away").catch(() => undefined);
  });
}
