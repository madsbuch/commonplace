// What screen is open and where in it, kept current for address/route metadata
// (APP-10) and reader state tracking.

import type { PdfDocument } from "./pdf";

export type ViewKind =
  | "home"
  | "page"
  | "page-history"
  | "library"
  | "library-item"
  | "person"
  | "institution"
  | "chat"
  | "memory"
  | "audio"
  | "recording"
  | "settings"
  | "ai-settings"
  | "lean-settings"
  | "voice-settings"
  | "search-settings"
  | "sync"
  | "costs"
  | "updates"
  | "diagnostics"
  | "other";

export interface CurrentView {
  path: string;
  /** The whole address: path, query and fragment. */
  address: string;
  kind: ViewKind;
  /** The page, library item, person, institution or chat on screen. */
  id: string | null;
  /** On a page: the block the cursor is in (its row id). */
  cursorBlockId: string | null;
  /** On a library item: its PDF as open in the viewer, and the page in view. */
  pdf: { itemId: string; page: number; doc: PdfDocument } | null;
  /** On a library item read as text: the section at the top of the view (LIB-26). */
  html: { itemId: string; anchor: string | null } | null;
}

let view: CurrentView = { path: "/", address: "/", kind: "home", id: null, cursorBlockId: null, pdf: null, html: null };

/** The screen an address shows. */
export function viewOfPath(path: string): Pick<CurrentView, "kind" | "id"> {
  const seg = path.split("?")[0]?.split("/").filter(Boolean) ?? [];
  const [a, b, c] = seg;
  if (seg.length === 0) return { kind: "home", id: null };
  if (a === "page" && b) return { kind: c === "history" ? "page-history" : "page", id: b };
  if (a === "library" && b === "people" && c) return { kind: "person", id: c };
  if (a === "library" && b === "institutions" && c) return { kind: "institution", id: c };
  if (a === "library" && b) return { kind: "library-item", id: b };
  if (a === "library") return { kind: "library", id: null };
  if (a === "chats" && b) return { kind: "chat", id: b };
  if (a === "audio" && b) return { kind: "recording", id: b };
  if (a === "audio") return { kind: "audio", id: null };
  if (a === "settings" && b === "ai") return { kind: "ai-settings", id: null };
  if (a === "settings" && b === "lean") return { kind: "lean-settings", id: null };
  if (a === "settings" && b === "voice") return { kind: "voice-settings", id: null };
  if (a === "settings" && b === "search") return { kind: "search-settings", id: null };
  if (a === "settings" && (b === "sync" || b === "costs" || b === "updates" || b === "diagnostics")) return { kind: b, id: null };
  if (a === "memory" || a === "settings" || a === "sync" || a === "costs") return { kind: a, id: null };
  return { kind: "other", id: null };
}

/** Called by the layout when the address changes. */
export function setPath(path: string, address = path): void {
  const next = viewOfPath(path);
  const same = next.kind === view.kind && next.id === view.id;
  view = { path, address, ...next, cursorBlockId: same ? view.cursorBlockId : null, pdf: same ? view.pdf : null, html: same ? view.html : null };
}

/** Called when a screen writes where it's scrolled to into the address (lib/address.ts). */
export function setAddress(address: string): void {
  view = { ...view, address };
}

/** Called by the page editor when the cursor moves to another block. */
export function setCursorBlock(id: string | null): void {
  view = { ...view, cursorBlockId: id };
}

// Spec: ATL-10
/** Called by the text reader as sections come into view (null when it closes). */
export function setHtmlInView(html: CurrentView["html"]): void {
  view = { ...view, html };
}

/** Called by the PDF viewer as pages come into view (null when it closes). */
export function setPdfInView(pdf: CurrentView["pdf"]): void {
  view = { ...view, pdf };
}

export function currentView(): CurrentView {
  return view;
}

// Spec: APP-10
/**
 * What each kind of address shows. Every screen's address also holds what it
 * shows within it (APP-10): a new screen, or a new kind of state on one, adds
 * it here.
 */
export const ROUTES: readonly { address: string; shows: string }[] = [
  { address: "/", shows: "The start page: the page last open, recordings being listened to, pinned pages, and the author's contributions per day." },
  {
    address: "/page/<page id>",
    shows: "A page of the book, in the editor. `#<block id>` is the block at the top of the view: opening it scrolls that block to the top.",
  },
  { address: "/page/<page id>/history", shows: "The page as it was at a chosen moment, `?at=<time>` (the latest without it)." },
  {
    address: "/library",
    shows: "The papers and books; `?tab=people` or `?tab=institutions` lists those instead, `?q=<words>` searches, `?kind=paper` or `?kind=book` filters.",
  },
  {
    address: "/library/<item id>",
    shows:
      "One paper or book: its details, and its PDF in a viewer (`#page=<n>`, the page in view) or, with `?view=text`, its HTML version as text (`#<section id>`, the section in view).",
  },
  { address: "/library/people/<person id>", shows: "A person: what they wrote, where they were, who they wrote with." },
  { address: "/library/institutions/<institution id>", shows: "An institution: its items and people." },
  { address: "/drawing/<block id>", shows: "A drawing block full screen, to draw on; Done goes back to its page." },
  { address: "/chats/<chat id>", shows: "One chat block expanded full screen, linking back to its page." },
  { address: "/memory", shows: "Your memory." },
  { address: "/audio", shows: "The audio library: recordings of papers read aloud, and spoken summaries." },
  { address: "/audio/<recording id>", shows: "One recording in the player, with its chapters; `#t=<seconds>` is the moment playing." },
  { address: "/settings", shows: "Settings: rows leading to AI and models, Lean, voice notes, library search, sync, AI costs, memory, updates and diagnostics, and the appearance switch." },
  { address: "/settings/ai", shows: "The OpenRouter key, the assistant's model and the model that reads library details." },
  { address: "/settings/lean", shows: "Whether this computer verifies Lean blocks (Lean with Mathlib), and setting that up." },
  { address: "/settings/voice", shows: "Whether this device has the speech model that transcribes voice notes, and downloading it." },
  { address: "/settings/search", shows: "Library search coverage (extracted PDF text and semantic embeddings) and downloading the on-device embedding model on computers." },
  { address: "/settings/sync", shows: "Sync with the author's other devices." },
  { address: "/settings/costs", shows: "What AI has cost; `?range=90d`, `1y` or `all` (the last 30 days without it)." },
  { address: "/settings/updates", shows: "Whether a newer build of Commonplace is available on GitHub, and installing it in place." },
  { address: "/settings/diagnostics", shows: "What happened in the app on this device (failures, work done, screens opened), and the work running now; `?show=failures` shows only failures." },
  { address: "/sync", shows: "Leads to /settings/sync." },
  { address: "/costs", shows: "Leads to /settings/costs." },
];
