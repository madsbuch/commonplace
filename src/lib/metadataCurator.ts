// ---------------------------------------------------------------------------
// Scoped metadata curation gateway for the writing assistant (ATL-5, ATL-14).
//
// The assistant never modifies the author's book/notes and never deletes
// library items or alters PDF/HTML content. This module exposes ONLY the
// narrow metadata writes allowed on `@`-linked library items: bibliographic
// details (title, year, kind, authors with institutions) and table of contents.
// ESLint keeps this module away from the book's data layer (book/blocks/db).
// ---------------------------------------------------------------------------

import { LIBRARY_TABLES, updateItem, updateToc } from "./library";
import { notifyTablesChanged } from "./live";
import { PEOPLE_TABLES, setItemAuthors } from "./people";
import type { TocEntry } from "./schemas";

export const CURATABLE_KINDS = ["paper", "book", "post"] as const;
export type CuratableKind = (typeof CURATABLE_KINDS)[number];

export interface CuratedAuthor {
  name: string;
  institutions: string[];
}

export interface LibraryMetadataPatch {
  title?: string;
  year?: number | null;
  kind?: CuratableKind;
  authors?: readonly CuratedAuthor[];
}

// Spec: ATL-14, LIB-5, PPL-2
/** Updates bibliographic metadata (title, year, kind, authors & institutions) on one library item. */
export async function curateLibraryMetadata(itemId: string, patch: LibraryMetadataPatch): Promise<void> {
  const detailsPatch: { title?: string; year?: number | null; kind?: CuratableKind } = {};
  if (patch.title !== undefined) detailsPatch.title = patch.title;
  if (patch.year !== undefined) detailsPatch.year = patch.year;
  if (patch.kind !== undefined) detailsPatch.kind = patch.kind;
  if (Object.keys(detailsPatch).length > 0) {
    await updateItem(itemId, detailsPatch);
  }
  if (patch.authors !== undefined) {
    await setItemAuthors(itemId, patch.authors);
  }
  notifyTablesChanged([...new Set([...LIBRARY_TABLES, ...PEOPLE_TABLES])]);
}

// Spec: ATL-14, LIB-14, AUD-17
/**
 * Replaces an item's table of contents and, if the item already has a verbatim
 * audio reading, refreshes that reading's chapters to match (keeping already-made
 * passages intact).
 */
export async function curateLibraryToc(itemId: string, toc: readonly TocEntry[]): Promise<{ readingRefreshed: boolean }> {
  await updateToc(itemId, toc);
  notifyTablesChanged(LIBRARY_TABLES);
  let readingRefreshed = false;
  try {
    const { getReading, refreshReading } = await import("./audio");
    const rec = await getReading(itemId);
    if (rec && rec.kind === "verbatim" && rec.script !== null) {
      readingRefreshed = await refreshReading(rec.id);
    }
  } catch {
    // Best-effort: the curated ToC is already saved even if the PDF isn't on this device yet.
  }
  return { readingRefreshed };
}
