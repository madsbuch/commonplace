// ---------------------------------------------------------------------------
// Shared library import orchestration (LIB-2, LIB-23, LIB-28, LIB-29, LIB-31,
// LNK-7): resolves arXiv identifiers, Hacker News threads, web/PDF URLs, and
// local PDF/EPUB/HTML files into library items. Used by both LibraryPage and
// in-page adding (AddToLibraryDialog, `@` mentions, and PDF drop on pages).
// ---------------------------------------------------------------------------

import { importArxiv } from "./arxiv";
import { detailsOf, messageOf, note } from "./diagnostics";
import { addFile, findByArxiv, findBySource, getItem, problemWith, type LibraryItem } from "./library";
import { classifyLibraryAddress, type ClassifiedAddress } from "./libraryImportModel";
import { findThread, importHnThread } from "./threads";
import { importWebPage } from "./web";
import { pdfBehind } from "./webModel";

export interface AddressImportResult {
  itemId: string;
  comment: string | null;
  kind: ClassifiedAddress["kind"];
}

// Spec: LIB-23, LIB-28, LIB-31, LNK-7
/**
 * Looks up whether `classified` already has a matching item in the local
 * library without making any network requests.
 */
export async function findExistingByAddress(classified: ClassifiedAddress): Promise<LibraryItem | null> {
  let id: string | null = null;
  if (classified.kind === "arxiv") {
    id = await findByArxiv(classified.arxivId);
  } else if (classified.kind === "hn") {
    id = await findThread("hn", String(classified.hnId));
  } else {
    id = await findBySource(pdfBehind(classified.url) ?? classified.url);
  }
  return id ? getItem(id) : null;
}

// Spec: LIB-23, LIB-28, LIB-29, LIB-31, LNK-7
/**
 * Imports an arXiv identifier, Hacker News thread URL, or web/PDF URL into the
 * library (or resolves to the existing item if already present).
 */
export async function importLibraryAddress(
  rawInput: string,
  onStep: (step: string) => void = () => undefined,
): Promise<AddressImportResult> {
  const classified = classifyLibraryAddress(rawInput);
  if (!classified) {
    throw new Error(`"${rawInput.trim()}" isn't an arXiv identifier or web address.`);
  }
  try {
    if (classified.kind === "hn") {
      const { itemId, comment } = await importHnThread(rawInput, onStep);
      return { itemId, comment, kind: "hn" };
    }
    if (classified.kind === "arxiv") {
      const itemId = await importArxiv(rawInput, onStep);
      return { itemId, comment: null, kind: "arxiv" };
    }
    const itemId = await importWebPage(rawInput, onStep);
    return { itemId, comment: null, kind: "web" };
  } catch (e) {
    // Spec: DIAG-1
    const source =
      classified.kind === "arxiv" ? "from arXiv" : classified.kind === "hn" ? "from Hacker News" : "from the web";
    note("error", "library", `Adding ${source} failed: ${messageOf(e)}`, detailsOf(e));
    throw e;
  }
}

export interface FileImportResult {
  itemIds: string[];
  problems: string[];
}

// Spec: LIB-2, LIB-24, LIB-37, LNK-7
/**
 * Validates and adds one or more PDF, EPUB or HTML files to the library, reporting
 * progress via `onStep` and collecting any per-file problems.
 */
export async function importLibraryFiles(
  files: readonly File[],
  onStep: (step: string) => void = () => undefined,
  knownProblems: readonly string[] = [],
): Promise<FileImportResult> {
  const issues = [...knownProblems];
  const itemIds: string[] = [];
  for (const f of files) {
    const problem = problemWith(f);
    if (problem) {
      issues.push(problem);
      continue;
    }
    onStep(`Adding ${f.name}…`);
    try {
      const id = await addFile(f);
      itemIds.push(id);
    } catch (e) {
      issues.push(`${f.name}: ${messageOf(e)}`);
    }
  }
  // Spec: DIAG-1
  for (const issue of issues) note("warning", "library", issue);
  return { itemIds, problems: issues };
}
