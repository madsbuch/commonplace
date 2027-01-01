/**
 * Light, dark and e-ink (APP-4, APP-5, APP-17, APP-19).
 *
 * The palette is tokens in App.css, the spec's `color.*` and `eink.*` values.
 * `data-theme="light" | "dark" | "eink"` on <html> picks one: the theme the
 * author pinned on this device, or, following the system, e-ink on an e-ink
 * device (Rust says, `device_eink`; kept so the first paint knows) and
 * whichever of light and dark the system is in elsewhere.
 *
 * The choice is kept in localStorage rather than the settings table: it has to
 * be known before the first paint, or the app flashes the wrong colours while
 * SQLite opens, and it's a per-device preference anyway. (As in Tally.)
 *
 * A change animates over `theme.transition`: where the WebView has View
 * Transitions, a pick grows out of the button pressed and a system change
 * fades in; where it doesn't (some Linux WebKits), the colours cross-fade.
 * With reduced motion asked for, it just switches.
 */
import { invoke } from "@tauri-apps/api/core";
import { useSyncExternalStore } from "react";
import { parseCommandFlag } from "./schemas";
import { animates, PAPER, resolveTheme, schemeOf, THEME_PREFS, type Theme, type ThemePref } from "./themeModel";

export type { Theme, ThemePref } from "./themeModel";

const KEY = "commonplace.theme";
/** Whether this device has an e-ink screen, as Rust last said ("1"). */
const EINK_KEY = "commonplace.eink-device";

// Spec: APP-5
/** `theme.transition` in the spec. */
export const THEME_TRANSITION_MS = 480;

const darkQuery = (): MediaQueryList | null =>
  typeof window !== "undefined" && typeof window.matchMedia === "function" ? window.matchMedia("(prefers-color-scheme: dark)") : null;

function storedPref(): ThemePref {
  try {
    const v = localStorage.getItem(KEY);
    return THEME_PREFS.find((p) => p === v) ?? "system";
  } catch {
    return "system";
  }
}

let einkDevice = false;
function storedEink(): boolean {
  try {
    return localStorage.getItem(EINK_KEY) === "1";
  } catch {
    return false;
  }
}

function resolve(pref: ThemePref): Theme {
  return resolveTheme(pref, { dark: darkQuery()?.matches ?? false, eink: einkDevice });
}

/** A point on screen, in CSS pixels from the top left. */
export interface Origin {
  x: number;
  y: number;
}

const THEMES: readonly Theme[] = ["light", "dark", "eink"];

let pref: ThemePref = "system";
let theme: Theme = "light";
let switches = 0;
const listeners = new Set<() => void>();

function reducedMotion(): boolean {
  return typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function paint(mode: Theme): void {
  const root = document.documentElement;
  root.setAttribute("data-theme", mode);
  root.style.colorScheme = schemeOf(mode);
  let meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (!meta) {
    meta = document.createElement("meta");
    meta.name = "theme-color";
    document.head.appendChild(meta);
  }
  meta.content = PAPER[mode];
  theme = mode;
  for (const l of listeners) l();
}

// Spec: APP-5, APP-17
/** Switches to `pref`'s theme, animated when it changes what's on screen between light and dark. */
function apply(next: ThemePref, from?: Origin): void {
  const mode = resolve(next);
  const root = document.documentElement;
  const before = root.getAttribute("data-theme");
  const n = ++switches;
  if (!animates(before === null ? null : (THEMES.find((t) => t === before) ?? null), mode, reducedMotion())) {
    paint(mode);
    return;
  }
  if ("startViewTransition" in document && typeof document.startViewTransition === "function") {
    root.classList.toggle("theme-reveal", from !== undefined);
    const transition = document.startViewTransition(() => paint(mode));
    if (from) {
      void transition.ready
        .then(() => {
          // Out to the farthest corner, so the circle ends covering it all.
          const r = Math.hypot(Math.max(from.x, window.innerWidth - from.x), Math.max(from.y, window.innerHeight - from.y));
          root.animate(
            { clipPath: [`circle(0px at ${from.x}px ${from.y}px)`, `circle(${r}px at ${from.x}px ${from.y}px)`] },
            { duration: THEME_TRANSITION_MS, easing: "cubic-bezier(0.4, 0, 0.2, 1)", pseudoElement: "::view-transition-new(root)" },
          );
        })
        .catch(() => {
          // Overtaken by another switch: the theme is applied anyway.
        });
    }
    void transition.finished
      .catch(() => undefined)
      .then(() => {
        if (n === switches) root.classList.remove("theme-reveal");
      });
    return;
  }
  // No View Transitions: let every colour ease into the new one.
  root.classList.add("theme-fade");
  paint(mode);
  setTimeout(() => {
    if (n === switches) root.classList.remove("theme-fade");
  }, THEME_TRANSITION_MS + 40);
}

// Spec: APP-4
/** Picks a theme for this device; `from` is the middle of the button pressed. */
export function setThemePref(next: ThemePref, from?: Origin): void {
  try {
    if (next === "system") localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, next);
  } catch {
    // Storage unavailable: still switch for this session.
  }
  pref = next;
  apply(next, from);
}

function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** The theme on screen, live. */
export function useTheme(): Theme {
  return useSyncExternalStore(subscribe, () => theme, () => theme);
}

/** The colour scheme on screen (e-ink is a light one), live: for Mantine, BlockNote and Shiki. */
export function useColorScheme(): "light" | "dark" {
  return schemeOf(useTheme());
}

// Spec: APP-17
/** Whether the e-ink theme is on screen, live. */
export function useEink(): boolean {
  return useTheme() === "eink";
}

/** Whether the e-ink theme is on screen now. */
export function einkShown(): boolean {
  return theme === "eink";
}

// Spec: APP-19
/** Asks Rust whether this device has an e-ink screen, keeps the answer for the next start, and follows it. */
async function learnDevice(): Promise<void> {
  let eink: boolean;
  try {
    eink = parseCommandFlag(await invoke("device_eink"));
  } catch {
    return; // Outside the app (a plain browser): no device to ask.
  }
  try {
    localStorage.setItem(EINK_KEY, eink ? "1" : "0");
  } catch {
    // Kept only to get the first paint right.
  }
  if (eink === einkDevice) return;
  einkDevice = eink;
  if (pref === "system") apply(pref);
}

/** The author's pick on this device ("system" when following it), live. */
export function useThemePref(): ThemePref {
  return useSyncExternalStore(subscribe, () => pref, () => pref);
}

/** Call once, before React renders. */
export function installTheme(): void {
  pref = storedPref();
  einkDevice = storedEink();
  apply(pref);
  void learnDevice();
  const follow = () => {
    if (pref === "system") apply(pref);
  };
  darkQuery()?.addEventListener("change", follow);
  // Back from the background: the system may have switched meanwhile.
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") follow();
  });
}
