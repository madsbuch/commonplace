// ---------------------------------------------------------------------------
// Pure decisions for adding library items from the library screen or from a
// page (LNK-7, LIB-2, LIB-23, LIB-28, LIB-29, LIB-31): classifying typed
// inputs (arXiv IDs, Hacker News threads, web/PDF URLs), recognizing library
// files (PDF/EPUB/HTML), and positioning inline `@` menu actions cleanly.
// Kept free of DOM/Tauri imports so unit tests exercise it directly.
// ---------------------------------------------------------------------------

import { parseArxivId } from "./arxivModel";
import { parseHnId } from "./threadModel";
import { hostOf, webAddress } from "./webModel";

export type ClassifiedAddress =
  | { kind: "arxiv"; arxivId: string; raw: string }
  | { kind: "hn"; hnId: number; raw: string }
  | { kind: "web"; url: string; host: string; raw: string };

// Spec: LIB-2
export const LIBRARY_FILE_ACCEPT = "application/pdf,.pdf,application/epub+zip,.epub,text/html,.html,.htm";

// Spec: LIB-23, LIB-28, LIB-31, LNK-7
/**
 * Classifies an address or identifier typed by the author into an arXiv paper,
 * a Hacker News thread, or a web page / PDF URL. Returns null for plain search
 * text that isn't any of those.
 */
export function classifyLibraryAddress(input: string): ClassifiedAddress | null {
  const raw = input.trim();
  if (raw === "") return null;
  const arxivId = parseArxivId(raw);
  if (arxivId !== null) return { kind: "arxiv", arxivId, raw };
  const hnId = parseHnId(raw);
  if (hnId !== null) return { kind: "hn", hnId, raw };
  const url = webAddress(raw);
  if (url !== null) return { kind: "web", url, host: hostOf(url), raw };
  return null;
}

/** Submit button wording for the address form. */
export function addressActionLabel(classified: ClassifiedAddress | null): string {
  if (!classified) return "Add";
  if (classified.kind === "arxiv") return "Add from arXiv";
  if (classified.kind === "hn") return "Add from Hacker News";
  return "Add";
}

// Spec: LNK-7
/** Title of the direct-add entry shown in the `@` mention menu for a recognized address. */
export function mentionAddTitle(classified: ClassifiedAddress): string {
  if (classified.kind === "arxiv") return `Add from arXiv: ${classified.arxivId}`;
  if (classified.kind === "hn") return "Add Hacker News thread";
  return `Add from ${classified.host}`;
}

// Spec: LNK-7
/** Initial label for the inline pending pill while a library item is being fetched. */
export function pendingImportLabel(classified: ClassifiedAddress): string {
  if (classified.kind === "arxiv") return `Adding ${classified.arxivId}…`;
  if (classified.kind === "hn") return "Adding Hacker News thread…";
  return `Adding from ${classified.host}…`;
}

// Spec: LIB-2
/** Whether a file looks like a PDF, EPUB or HTML file accepted by the library. */
export function isLibraryFile(file: { type: string; name: string }): boolean {
  const type = file.type.split(";")[0]?.trim().toLowerCase() ?? "";
  if (type === "application/pdf" || type === "text/html" || type === "application/epub+zip") return true;
  return /\.(pdf|epub|html?)$/i.test(file.name);
}

/** Collects all PDF, EPUB and HTML files from a FileList or iterable. */
export function libraryFilesIn(files: ArrayLike<File> | null | undefined): File[] {
  if (!files) return [];
  const out: File[] = [];
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    if (f && isLibraryFile(f)) out.push(f);
  }
  return out;
}

/**
 * Whether `@` typed after `charBefore` should open the link suggestion menu.
 * Allows start of block, whitespace, and opening punctuation so email addresses
 * like `alice@example.com` don't open the menu.
 */
export function isMentionTriggerAllowed(charBefore: string): boolean {
  return charBefore === "" || /[\s([{"'—–-]/.test(charBefore);
}

// Spec: LNK-7
/**
 * Whether the `@` mention menu should include the "Add to library…" entry.
 * Keeps the menu open while typing an arXiv ID or URL (which have no spaces
 * and won't match existing titles mid-way), while still letting an accidental
 * literal `@` followed by a long sentence close naturally.
 */
export function shouldOfferAddInMention(query: string, existingCount: number): boolean {
  if (existingCount > 0) return true;
  const trimmed = query.trim();
  if (trimmed === "") return true;
  if (classifyLibraryAddress(trimmed) !== null) return true;
  if (!/\s/.test(query)) return true;
  return trimmed.length <= 30;
}

// Spec: LNK-7
/**
 * Places optional library-add entries into a grouped `@` menu list without
 * splitting any group or creating duplicate `"Library"` section headers.
 *
 * - When `top` is given (e.g. a direct "Add from arXiv: …" or an already-stored
 *   exact address match), the `"Library"` group moves to the front with `top`
 *   first so pressing Enter picks it immediately.
 * - Otherwise `addAction` sits at the end of the existing `"Library"` group, or
 *   at the bottom of the list when no library items matched.
 */
export function placeLibraryMenuEntries<T extends { group?: string }>(
  items: readonly T[],
  extra: { top?: T; addAction?: T },
): T[] {
  const { top, addAction } = extra;
  if (top !== undefined) {
    const library = items.filter((item) => item.group === "Library");
    const others = items.filter((item) => item.group !== "Library");
    return [top, ...library, ...(addAction !== undefined ? [addAction] : []), ...others];
  }
  if (addAction === undefined) return [...items];
  let lastLibrary = -1;
  for (let i = 0; i < items.length; i++) {
    if (items[i]?.group === "Library") lastLibrary = i;
  }
  if (lastLibrary === -1) return [...items, addAction];
  return [...items.slice(0, lastLibrary + 1), addAction, ...items.slice(lastLibrary + 1)];
}
