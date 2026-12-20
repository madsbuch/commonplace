// ---------------------------------------------------------------------------
// Whether the author put the sidebar away (APP-20): kept on this device, in
// localStorage, read by the layout solver (`computeLayout`'s `sidebarAway`).
// ---------------------------------------------------------------------------

import { useSyncExternalStore } from "react";

const KEY = "sidebar-away";

function load(): boolean {
  try {
    return localStorage.getItem(KEY) === "1";
  } catch {
    return false;
  }
}

let away = typeof window !== "undefined" ? load() : false;
const watchers = new Set<() => void>();

export function getSidebarAway(): boolean {
  return away;
}

// Spec: APP-20
/** Puts the sidebar away (it then opens over the screen) or brings it back beside it. */
export function setSidebarAway(next: boolean): void {
  if (next === away) return;
  away = next;
  try {
    localStorage.setItem(KEY, next ? "1" : "0");
  } catch {
    // Kept for this run only.
  }
  for (const w of watchers) w();
}

export function useSidebarAway(): boolean {
  return useSyncExternalStore(
    (fn) => {
      watchers.add(fn);
      return () => watchers.delete(fn);
    },
    getSidebarAway,
    () => false,
  );
}
