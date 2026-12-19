// ---------------------------------------------------------------------------
// Which theme shows, and whether a change to it animates (APP-4, APP-5,
// APP-19): pure, so it's tested without a window.
// ---------------------------------------------------------------------------

/** What the author picked on this device ("system": follow it). */
export type ThemePref = "system" | "light" | "dark" | "eink";
/** What's on screen. */
export type Theme = "light" | "dark" | "eink";

export const THEME_PREFS: readonly ThemePref[] = ["system", "light", "dark", "eink"];

// Spec: APP-4, APP-17
/** Each theme's paper (`color.paper`, its dark value, `eink.paper`): what the window shows behind the page. */
export const PAPER: Record<Theme, string> = { light: "#faf7f1", dark: "#15171c", eink: "#ffffff" };

// Spec: APP-4, APP-19
/** The theme `pref` shows: following the system means e-ink on an e-ink device, else the system's light or dark. */
export function resolveTheme(pref: ThemePref, system: { dark: boolean; eink: boolean }): Theme {
  if (pref !== "system") return pref;
  if (system.eink) return "eink";
  return system.dark ? "dark" : "light";
}

// Spec: APP-5
/** Whether a change from `before` to `after` animates: between light and dark, unless reduced motion is asked for. */
export function animates(before: Theme | null, after: Theme, reducedMotion: boolean): boolean {
  if (before === null || before === after || reducedMotion) return false;
  return before !== "eink" && after !== "eink";
}

/** The colour scheme Mantine and BlockNote draw in: e-ink is a light one. */
export function schemeOf(theme: Theme): "light" | "dark" {
  return theme === "dark" ? "dark" : "light";
}
