// ---------------------------------------------------------------------------
// Steps the system's Back takes within a screen before it leaves it (LIB-46):
// a reader that followed a link in its text holds Back while it has a place
// to return to. On Android, Back is then taken over (Tauri's back-button
// listener) and returns there; with nothing held, the listener goes away and
// Back does what it always did. Elsewhere there's no system Back to take:
// the screen's own Back button does it.
// ---------------------------------------------------------------------------

import { onBackButtonPress } from "@tauri-apps/api/app";
import type { PluginListener } from "@tauri-apps/api/core";
import { messageOf, note } from "./diagnostics";
import { isAndroid } from "./sync";

const held: Array<() => void> = [];
let listening: Promise<PluginListener | null> | null = null;

function listen(): void {
  if (listening || !isAndroid()) return;
  listening = onBackButtonPress(({ canGoBack }) => {
    const step = held[held.length - 1];
    if (step) step();
    // Let go of meanwhile: Back as it would have been.
    else if (canGoBack) window.history.back();
  }).catch((e: unknown) => {
    note("warning", "app", "Couldn't take over Back", messageOf(e));
    return null;
  });
}

function stopListening(): void {
  const l = listening;
  listening = null;
  void l?.then((x) => x?.unregister()).catch(() => undefined);
}

// Spec: LIB-46
/** Has the system's Back run `step` until the returned function lets go. The latest held runs first. */
export function holdBack(step: () => void): () => void {
  held.push(step);
  listen();
  return () => {
    const i = held.lastIndexOf(step);
    if (i >= 0) held.splice(i, 1);
    if (held.length === 0) stopListening();
  };
}
