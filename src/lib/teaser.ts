// ---------------------------------------------------------------------------
// Taking an item's teaser (LIB-41): the line of its text the library's list
// shows under its title. Found once per item, on whichever device first has
// its text, and kept (`library_items.teaser`, synced); "" where its text
// gives none. What's picked is decided in `teaserModel.ts`.
// ---------------------------------------------------------------------------

import { store } from "./db";
import { note } from "./diagnostics";
import { hasFile, listItems, readFile, readHtml, type LibraryItem } from "./library";
import { notifyTablesChanged, onTablesChanged } from "./live";
import { cleanTeaser, teaserFromPages, teaserFromParagraphs } from "./teaserModel";
import { threadTree } from "./threadModel";

/** What isn't the text's own: its title, authors, figures, the page around it. */
const NOT_TEXT = "figure, figcaption, table, nav, header, footer, aside, .ltx_authors, .ltx_title, .ltx_dates, .ltx_keywords, .ltx_classification, .epub-mark";

/** Where the abstract is, in LaTeXML's HTML and in pages that name it. */
const ABSTRACT = ".ltx_abstract, #abstract, section.abstract, div.abstract, [role='doc-abstract']";

/** The text of HTML (a thread's story or comment, as the site gives it: its paragraphs apart, where it starts each with a bare `<p>`). */
function textOfHtml(html: string): string {
  return new DOMParser().parseFromString(html.replace(/<(p|br|div|li)\b/gi, " <$1"), "text/html").body.textContent ?? "";
}

/** From an HTML version: its abstract, else its opening. */
function fromHtml(html: string): string {
  const doc = new DOMParser().parseFromString(html, "text/html");
  const box = doc.querySelector(ABSTRACT);
  // Its heading ("Abstract") apart: an element's text runs it into the first word.
  box?.querySelectorAll("h1, h2, h3, h4, h5, h6, .ltx_title").forEach((h) => h.remove());
  const abstract = box ? [...box.childNodes].map((n) => n.textContent ?? "").join(" ") : null;
  const paragraphs = [...doc.querySelectorAll("p")].filter((p) => !p.closest(NOT_TEXT)).map((p) => p.textContent ?? "");
  return teaserFromParagraphs(abstract, paragraphs);
}

/** A PDF's first pages' text: what the library extracted for search, else read from the PDF here. */
async function pdfPages(item: LibraryItem): Promise<string[] | null> {
  const { getLibraryText } = await import("./librarySearch");
  const kept = await getLibraryText(item.id);
  if (kept) return kept;
  if (!(await hasFile(item.id))) return null;
  const { openPdf } = await import("./pdf");
  const pdf = await openPdf((await readFile(item.id)).slice());
  try {
    const pages: string[] = [];
    for (let n = 1; n <= Math.min(3, pdf.doc.numPages); n++) {
      const content = await (await pdf.doc.getPage(n)).getTextContent();
      pages.push(content.items.map((i) => ("str" in i ? i.str + (i.hasEOL ? "\n" : " ") : "")).join(""));
    }
    return pages;
  } finally {
    pdf.close();
  }
}

// Spec: LIB-41
/** An item's teaser, from what this device has of its text; null when it has none of it yet. */
export async function teaserOf(item: LibraryItem): Promise<string | null> {
  if (item.kind === "thread") {
    const { readThread } = await import("./threads");
    const { thread, comments } = await readThread(item.id);
    if (!thread) return null;
    const tree = threadTree(comments, thread.storyId);
    const own = tree.story?.text ? cleanTeaser(textOfHtml(tree.story.text)) : "";
    if (own !== "") return own;
    const first = tree.replies.find((r) => r.comment.text);
    return first?.comment.text ? cleanTeaser(textOfHtml(first.comment.text)) : comments.length > 0 ? "" : null;
  }
  const html = await readHtml(item.id);
  if (html !== null) return fromHtml(html);
  const pages = await pdfPages(item);
  return pages === null ? null : teaserFromPages(pages);
}

let running = false;
let again = false;
/** Items whose text wasn't here when last looked at: looked at again when text arrives. */
const waiting = new Set<string>();

/** Takes the teaser of every item without one, one at a time. */
async function fillTeasers(): Promise<void> {
  if (running) {
    again = true;
    return;
  }
  running = true;
  try {
    do {
      again = false;
      const missing = (await listItems()).filter((i) => i.teaser === null && !waiting.has(i.id));
      let wrote = false;
      for (const item of missing) {
        try {
          const teaser = await teaserOf(item);
          if (teaser === null) {
            waiting.add(item.id);
            continue;
          }
          await store({ op: "set_teaser", id: item.id, teaser });
          wrote = true;
        } catch (e) {
          waiting.add(item.id);
          note("warning", "library", `Couldn't take a line of “${item.title}” for the list`, e instanceof Error ? e.message : String(e));
        }
        // Let the screens breathe between items.
        await new Promise((r) => setTimeout(r, 20));
      }
      if (wrote) notifyTablesChanged(["library_items"]);
    } while (again);
  } finally {
    running = false;
  }
}

let following = false;
let timer: ReturnType<typeof setTimeout> | null = null;

function soon(ms: number): void {
  if (timer !== null) clearTimeout(timer);
  timer = setTimeout(() => {
    timer = null;
    void fillTeasers();
  }, ms);
}

// Spec: LIB-41
/** Keeps every item's teaser taken: once the app starts, and as items and their text arrive. */
export function followTeasers(): void {
  if (following) return;
  following = true;
  onTablesChanged(["library_items"], () => soon(1500));
  // Its text arrived (a PDF, an HTML version, a thread's comments, text extracted elsewhere): look again.
  onTablesChanged(["library_files", "library_html", "library_text", "thread_comments"], () => {
    waiting.clear();
    soon(1500);
  });
  soon(2500);
}
