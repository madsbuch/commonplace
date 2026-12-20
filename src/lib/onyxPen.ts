// ---------------------------------------------------------------------------
// A Boox's own pen layer (DRAW-9): on an Onyx Boox the e-ink panel draws the
// pen's line itself as the pen moves, through Onyx's pen SDK (the onyx-pen
// plugin), far sooner than the web view can paint it. A full-screen drawing
// starts it over its sheet and takes each stroke as the pen lifts. Elsewhere
// the plugin says it isn't there (or isn't callable at all) and the sheet
// draws as usual. The decisions about its points are in `drawingModel.ts`.
// ---------------------------------------------------------------------------

import { addPluginListener, invoke, type PluginListener } from "@tauri-apps/api/core";
import { detailsOf, messageOf, note } from "./diagnostics";
import type { PixelRect } from "./drawingModel";
import { parsePenLayerAvailable, parsePenLayerBegun, parsePenLayerPoints, parsePenLayerState } from "./schemas";

const PLUGIN = "onyx-pen";

/** Where the panel may draw and how: the paper's rectangle, the line's breadth (web view pixels) and colour (ARGB), and whether it draws at all. */
export interface PenLayerSetup {
  limit: PixelRect;
  exclude: PixelRect[];
  strokeWidth: number;
  color: number;
  enabled: boolean;
}

export interface PenLayerEvents {
  /** The pen came down on the panel. */
  begin(): void;
  /** A stroke drawn, as the pen lifted: `[x, y, pressure, …]` in the web view's pixels. */
  stroke(points: number[]): void;
  /** Where the eraser end went. */
  erase(points: number[]): void;
  /** Whether the panel is drawing the pen's line (off while the page shows again, or the app is away). */
  state(on: boolean, error: string | undefined): void;
}

export interface PenLayer {
  /** Where the web view sits on the screen, in its pixels. */
  offset: { x: number; y: number };
  update(setup: PenLayerSetup): Promise<void>;
  /** Lets the panel show the page again once the pen has been up a moment, so its line gives way to the sheet's. */
  refresh(): void;
  end(): Promise<void>;
}

let availability: Promise<boolean> | null = null;

// Spec: DRAW-9
/** Whether this device has the pen layer: asked once. */
export function penLayerAvailable(): Promise<boolean> {
  availability ??= invoke(`plugin:${PLUGIN}|available`)
    .then((raw) => {
      const a = parsePenLayerAvailable(raw);
      note("info", "drawing", a.available ? "Boox's pen layer is there" : `No Boox pen layer: ${a.reason}`);
      return a.available;
    })
    // Not an Android build, or no such plugin: nothing to note.
    .catch(() => false);
  return availability;
}

// Spec: DRAW-9
/** Starts the pen layer over the sheet; none when it fails (noted), and the sheet draws by itself. */
export async function beginPenLayer(setup: PenLayerSetup, on: PenLayerEvents): Promise<PenLayer | null> {
  const listeners: PluginListener[] = [];
  const stop = () => {
    for (const l of listeners.splice(0)) void l.unregister().catch(() => undefined);
  };
  try {
    listeners.push(await addPluginListener(PLUGIN, "begin", () => on.begin()));
    listeners.push(await addPluginListener(PLUGIN, "stroke", (raw: unknown) => on.stroke(parsePenLayerPoints(raw))));
    listeners.push(await addPluginListener(PLUGIN, "erase", (raw: unknown) => on.erase(parsePenLayerPoints(raw))));
    listeners.push(
      await addPluginListener(PLUGIN, "state", (raw: unknown) => {
        const s = parsePenLayerState(raw);
        if (!s) return;
        if (s.error) note("warning", "drawing", "Boox's pen layer stumbled", s.error);
        on.state(s.on, s.error);
      }),
    );
    const begun = parsePenLayerBegun(await invoke(`plugin:${PLUGIN}|begin`, { ...setup }));
    note(
      "info",
      "drawing",
      "Boox's pen layer drawing over a sheet",
      `limit ${JSON.stringify(setup.limit)}, line ${setup.strokeWidth.toFixed(1)} px, web view at ${begun.offsetX},${begun.offsetY}, pressure up to ${begun.maxPressure}, ratio ${window.devicePixelRatio}`,
    );
    let ended = false;
    return {
      offset: { x: begun.offsetX, y: begun.offsetY },
      update: async (next) => {
        if (ended) return;
        await invoke(`plugin:${PLUGIN}|update`, { ...next }).catch((e: unknown) => note("warning", "drawing", `Boox's pen layer didn't move: ${messageOf(e)}`, detailsOf(e)));
      },
      refresh: () => {
        if (!ended) void invoke(`plugin:${PLUGIN}|refresh`).catch(() => undefined);
      },
      end: async () => {
        if (ended) return;
        ended = true;
        stop();
        await invoke(`plugin:${PLUGIN}|end`).catch((e: unknown) => note("warning", "drawing", `Boox's pen layer didn't end: ${messageOf(e)}`, detailsOf(e)));
      },
    };
  } catch (e) {
    stop();
    note("warning", "drawing", `Boox's pen layer didn't start: ${messageOf(e)}`, detailsOf(e));
    return null;
  }
}
