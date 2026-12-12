// ---------------------------------------------------------------------------
// Shared `@` link menu search (LNK-1, LNK-2, LNK-4, LNK-5, QUOTE-2): used by
// the page editor and by quote attributions so both offer the exact same
// pages, library items (with where they're already linked) and blocks.
// ---------------------------------------------------------------------------

import { linksToLibrary, searchLinkTargets, type LinkTarget } from "./book";
import { linkingPages, type ItemLink } from "./bookModel";
import { KIND_NAMES, searchItems, type LibraryItem } from "./library";

export type LinkChoiceTarget =
  | { kind: "pageLink"; pageId: string; blockId: string }
  | { kind: "libraryLink"; itemId: string };

export interface LinkChoice {
  key: string;
  title: string;
  subtext: string;
  group: "Pages" | "Library" | "Blocks";
  target: LinkChoiceTarget;
}

// Spec: LNK-5
/** A library item in the link menu: what it is, and the pages that link to it already. */
export function itemLinkLine(item: LibraryItem, pages: readonly ItemLink[]): string {
  const what = [KIND_NAMES[item.kind], item.year].filter(Boolean).join(" · ");
  if (pages.length === 0) return what;
  const names = pages.slice(0, 3).map((p) => p.pageTitle);
  const more = pages.length - names.length;
  return `${what} · linked from ${names.join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
}

// Spec: LNK-1, LNK-2, LNK-4, LNK-5, QUOTE-2
/** Searches pages, library items and blocks that `@query` can link to. */
export async function searchLinkChoices(query: string, currentPageId: string | null): Promise<LinkChoice[]> {
  const [targets, items, links] = await Promise.all([
    searchLinkTargets(query),
    searchItems(query, query.trim().length < 2 ? 4 : 8),
    linksToLibrary(),
  ]);
  const toTarget = (t: LinkTarget): LinkChoice => ({
    key: t.blockId ? `blk:${t.pageId}:${t.blockId}` : `page:${t.pageId}`,
    title: t.blockId ? (t.snippet ?? "") : t.title,
    subtext: t.blockId ? `in ${t.title}` : "Page",
    group: t.blockId ? "Blocks" : "Pages",
    target: { kind: "pageLink", pageId: t.pageId, blockId: t.blockId ?? "" },
  });
  const shown = targets.filter((t) => currentPageId === null || t.pageId !== currentPageId || t.blockId !== null);
  return [
    ...shown.filter((t) => t.blockId === null).map(toTarget),
    ...items.map(
      (item): LinkChoice => ({
        key: `lib:${item.id}`,
        title: item.title || "Untitled",
        subtext: itemLinkLine(item, linkingPages(links.get(item.id) ?? [])),
        group: "Library",
        target: { kind: "libraryLink", itemId: item.id },
      }),
    ),
    ...shown.filter((t) => t.blockId !== null).map(toTarget),
  ];
}
