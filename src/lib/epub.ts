// ---------------------------------------------------------------------------
// An EPUB made into an item's HTML version (LIB-37), its details read from
// its own metadata (LIB-39), refused when it's locked (LIB-40). Rust unzips
// it (`epub_unpack`, src-tauri/src/library.rs); here, with the browser's
// DOM, its package is read, its chapters are joined in their reading order,
// ids and links made to hold in one document, pictures put inside it, and
// marks left where its own contents point, which `sectionsOf` (paperHtml.ts)
// takes as the contents. The pure parts are in epubModel.ts.
// ---------------------------------------------------------------------------

import { invoke } from "@tauri-apps/api/core";
import { sanitizePaper, sectionsOf, textOf } from "./paperHtml";
import type { TocEntry } from "./schemas";
import {
  anchorIn,
  chapterAnchor,
  cleanText,
  contentsAnchor,
  fragmentId,
  isExternal,
  isLocked,
  LOCKED_MESSAGE,
  parseEpubEntries,
  parseOptionalEpubEntries,
  pictureType,
  resolvePath,
  splitHref,
  yearOf,
  type EpubEntry,
  type Encrypted,
} from "./epubModel";

/** What an EPUB's own metadata gives (LIB-39). */
export interface EpubDetails {
  title: string | null;
  authors: string[];
  year: number | null;
}

/** An EPUB as an item: its details, its HTML version (safe, self-contained) and its contents. */
export interface Epub extends EpubDetails {
  html: string;
  toc: TocEntry[];
  /** Its text from the beginning, for the model to read its details from. */
  text: string;
}

// Spec: LIB-40
/** An EPUB locked with DRM, which isn't added. */
export class LockedEpubError extends Error {
  constructor() {
    super(LOCKED_MESSAGE);
    this.name = "LockedEpubError";
  }
}

// Spec: LIB-37
/** What's inside an EPUB sent as base64, unzipped by Rust. */
export async function unpackEpub(base64: string): Promise<EpubEntry[]> {
  return parseEpubEntries(await invoke("epub_unpack", { data: base64 }));
}

/** What's inside the EPUB item `itemId` was added from; null when this device doesn't have it. */
export async function unpackItemEpub(itemId: string): Promise<EpubEntry[] | null> {
  return parseOptionalEpubEntries(await invoke("library_epub_unpack", { itemId }));
}

const OPS_NS = "http://www.idpf.org/2007/ops";

function xml(text: string): Document {
  return new DOMParser().parseFromString(text, "application/xml");
}

/** A chapter as a document: as XHTML, or, where it isn't well-formed (as older EPUBs often aren't), as HTML. */
function chapterDoc(text: string): Document {
  const doc = new DOMParser().parseFromString(text, "application/xhtml+xml");
  if (doc.getElementsByTagName("parsererror").length === 0 && doc.getElementsByTagName("body")[0]) return doc;
  return new DOMParser().parseFromString(text, "text/html");
}

/** Elements named `local`, whatever namespace or prefix they're written with (`dc:title`, `opf:item`). */
function byName(root: Document | Element, local: string): Element[] {
  return [...root.getElementsByTagNameNS("*", local)];
}

/** Children of `el` named `local`, in any namespace. */
function childrenNamed(el: Element, local: string): Element[] {
  return [...el.children].filter((c) => c.localName === local);
}

interface ManifestItem {
  path: string;
  mediaType: string;
  properties: string[];
}

interface Package {
  /** Where the package document is: links in it are relative to it. */
  path: string;
  doc: Document;
  manifest: Map<string, ManifestItem>;
  spine: string[];
}

function packageOf(files: Map<string, EpubEntry>): Package {
  const container = files.get("META-INF/container.xml")?.text;
  if (!container) throw new Error("The file isn't an EPUB: it has no META-INF/container.xml.");
  const rootfile = byName(xml(container), "rootfile")[0]?.getAttribute("full-path");
  const text = rootfile ? files.get(rootfile)?.text : undefined;
  if (!rootfile || !text) throw new Error("The EPUB names no package document it holds.");
  const doc = xml(text);
  const manifest = new Map<string, ManifestItem>();
  for (const item of byName(doc, "item")) {
    const id = item.getAttribute("id");
    const href = item.getAttribute("href");
    if (!id || !href) continue;
    manifest.set(id, {
      path: resolvePath(rootfile, href),
      mediaType: item.getAttribute("media-type") ?? "",
      properties: (item.getAttribute("properties") ?? "").split(/\s+/).filter((p) => p !== ""),
    });
  }
  const spine = byName(doc, "itemref").flatMap((ref) => {
    const item = manifest.get(ref.getAttribute("idref") ?? "");
    return item ? [item.path] : [];
  });
  return { path: rootfile, doc, manifest, spine };
}

// Spec: LIB-40
/** What `META-INF/encryption.xml` says is encrypted. */
function encryptedIn(files: Map<string, EpubEntry>): Encrypted[] {
  const text = files.get("META-INF/encryption.xml")?.text;
  if (!text) return [];
  return byName(xml(text), "EncryptedData").map((d) => ({
    algorithm: byName(d, "EncryptionMethod")[0]?.getAttribute("Algorithm") ?? "",
    uri: byName(d, "CipherReference")[0]?.getAttribute("URI") ?? "",
  }));
}

// Spec: LIB-39
/**
 * The title, authors and year an EPUB's package gives: its first title, its
 * creators who are authors (EPUB 2's `opf:role`, EPUB 3's refinements; all
 * of them when none is said to be), and the year of its publication date.
 */
function detailsOf(pkg: Package): EpubDetails {
  const metadata = byName(pkg.doc, "metadata")[0] ?? pkg.doc.documentElement;
  const title = cleanText(byName(metadata, "title")[0]?.textContent) || null;
  const roles = new Map<string, string>();
  for (const meta of byName(metadata, "meta")) {
    const refines = meta.getAttribute("refines");
    if (refines?.startsWith("#") && meta.getAttribute("property") === "role") roles.set(refines.slice(1), cleanText(meta.textContent));
  }
  const creators = byName(metadata, "creator").map((c) => ({
    name: cleanText(c.textContent),
    role: c.getAttributeNS("http://www.idpf.org/2007/opf", "role") ?? c.getAttribute("opf:role") ?? roles.get(c.getAttribute("id") ?? "") ?? null,
  }));
  const named = creators.filter((c) => c.name !== "");
  const authors = named.some((c) => c.role === "aut") ? named.filter((c) => c.role === "aut" || c.role === null) : named;
  const dates = byName(metadata, "date");
  const published =
    dates.find((d) => (d.getAttributeNS("http://www.idpf.org/2007/opf", "event") ?? d.getAttribute("opf:event")) === "publication") ?? dates[0];
  return { title, authors: authors.map((a) => a.name), year: yearOf(published?.textContent) };
}

/** A file of the EPUB by its path, letting case differ (some EPUBs are packed on systems where it doesn't). */
function lookup(files: Map<string, EpubEntry>, path: string): EpubEntry | undefined {
  return files.get(path) ?? [...files.values()].find((f) => f.path.toLowerCase() === path.toLowerCase());
}

/** One entry of the EPUB's own contents: what it's called, where it points, what's under it. */
interface Point {
  title: string;
  href: { path: string; fragment: string | null } | null;
  children: Point[];
}

/** EPUB 3's contents: the navigation document's `toc` nav, its nested lists. */
function navPoints(nav: Document, at: string): Point[] {
  const navs = byName(nav, "nav");
  const toc = navs.find((n) => (n.getAttributeNS(OPS_NS, "type") ?? n.getAttribute("epub:type") ?? "").split(/\s+/).includes("toc")) ?? navs[0];
  const list = toc ? byName(toc, "ol")[0] : undefined;
  const walk = (ol: Element): Point[] =>
    childrenNamed(ol, "li").map((li) => {
      const label = childrenNamed(li, "a")[0] ?? childrenNamed(li, "span")[0];
      const href = label?.getAttribute("href");
      const sub = childrenNamed(li, "ol")[0];
      return {
        title: cleanText(label?.textContent),
        href: href && !isExternal(href) ? { path: resolvePath(at, href), fragment: splitHref(href).fragment } : null,
        children: sub ? walk(sub) : [],
      };
    });
  return list ? walk(list) : [];
}

/** EPUB 2's contents: the NCX's navigation map. */
function ncxPoints(ncx: Document, at: string): Point[] {
  const map = byName(ncx, "navMap")[0];
  const walk = (el: Element): Point[] =>
    childrenNamed(el, "navPoint").map((p) => {
      const src = childrenNamed(p, "content")[0]?.getAttribute("src");
      return {
        title: cleanText(childrenNamed(p, "navLabel")[0]?.textContent),
        href: src ? { path: resolvePath(at, src), fragment: splitHref(src).fragment } : null,
        children: walk(p),
      };
    });
  return map ? walk(map) : [];
}

function contentsOf(pkg: Package, files: Map<string, EpubEntry>): Point[] {
  const nav = [...pkg.manifest.values()].find((i) => i.properties.includes("nav"));
  const navText = nav ? lookup(files, nav.path)?.text : undefined;
  if (nav && navText) {
    const points = navPoints(chapterDoc(navText), nav.path);
    if (points.length > 0) return points;
  }
  const spineToc = byName(pkg.doc, "spine")[0]?.getAttribute("toc");
  const ncx = (spineToc ? pkg.manifest.get(spineToc) : undefined) ?? [...pkg.manifest.values()].find((i) => i.mediaType === "application/x-dtbncx+xml");
  const ncxText = ncx ? lookup(files, ncx.path)?.text : undefined;
  return ncx && ncxText ? ncxPoints(xml(ncxText), ncx.path) : [];
}

/** A picture of the EPUB as a `data:` URL, or null when it doesn't hold it. */
function pictureUrl(files: Map<string, EpubEntry>, path: string): string | null {
  const entry = lookup(files, path);
  if (entry?.data) return `data:${pictureType(entry.path)};base64,${entry.data}`;
  if (entry?.text && /\.svg$/i.test(entry.path)) return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(entry.text)}`;
  return null;
}

const XLINK_NS = "http://www.w3.org/1999/xlink";

// Spec: LIB-37
/**
 * Chapter `i`, read from `path`, as a section of the joined document: its
 * ids made its own, links to other chapters made to point inside the
 * document (those to what it doesn't hold, or to the network, as they
 * were), and its pictures put inside it.
 */
function chapterSection(out: Document, i: number, path: string, text: string, chapters: Map<string, number>, files: Map<string, EpubEntry>): Element {
  const src = chapterDoc(text);
  const body = src.getElementsByTagName("body")[0];
  const section = out.createElement("section");
  section.id = chapterAnchor(i);
  section.className = "epub-chapter";
  if (!body) return section;
  for (const node of [...body.childNodes]) section.append(out.importNode(node, true));
  // Old EPUBs name their places with `<a name>`.
  for (const a of section.querySelectorAll("a[name]:not([id])")) a.id = a.getAttribute("name") ?? "";
  for (const el of section.querySelectorAll("[id]")) el.id = anchorIn(i, el.id);
  for (const a of section.querySelectorAll("a[name]")) a.removeAttribute("name");
  for (const a of section.querySelectorAll("a[href]")) {
    const href = a.getAttribute("href") ?? "";
    if (isExternal(href)) continue;
    const target = resolvePath(path, href);
    const j = chapters.get(target);
    const { fragment } = splitHref(href);
    if (j === undefined) a.removeAttribute("href");
    else a.setAttribute("href", `#${fragment ? anchorIn(j, fragmentId(fragment)) : chapterAnchor(j)}`);
  }
  for (const img of section.querySelectorAll("img")) {
    const url = pictureUrl(files, resolvePath(path, img.getAttribute("src") ?? ""));
    img.removeAttribute("srcset");
    if (url) img.setAttribute("src", url);
    else img.remove();
  }
  // A cover or figure drawn as SVG names its picture with `xlink:href` (or `href`).
  for (const image of section.getElementsByTagNameNS("http://www.w3.org/2000/svg", "image")) {
    const href = image.getAttributeNS(XLINK_NS, "href") ?? image.getAttribute("href") ?? "";
    const url = href ? pictureUrl(files, resolvePath(path, href)) : null;
    image.removeAttributeNS(XLINK_NS, "href");
    if (url) image.setAttribute("href", url);
    else image.removeAttribute("href");
  }
  return section;
}

/** The empty mark where a contents entry points; `sectionsOf` reads the contents from these. */
function epubMark(out: Document, n: number, depth: number, title: string): Element {
  const mark = out.createElement("span");
  mark.id = contentsAnchor(n);
  mark.className = "epub-mark";
  mark.setAttribute("data-toc-depth", String(depth));
  mark.setAttribute("data-toc-title", title);
  return mark;
}

// Spec: LIB-37
/** Marks every entry of the contents where it points, in the document's own sections; entries pointing nowhere it holds are left out, what's under them kept. */
function markContents(out: Document, root: Element, points: Point[], chapters: Map<string, number>): number {
  let n = 0;
  const walk = (list: Point[], depth: number) => {
    for (const p of list) {
      const i = p.href ? chapters.get(p.href.path) : undefined;
      const section = i === undefined ? null : root.querySelector(`[id="${CSS.escape(chapterAnchor(i))}"]`);
      if (i !== undefined && section && p.title !== "") {
        const fragment = p.href?.fragment;
        const target = fragment ? section.querySelector(`[id="${CSS.escape(anchorIn(i, fragmentId(fragment)))}"]`) : null;
        const mark = epubMark(out, n++, depth, p.title);
        if (target) target.before(mark);
        else section.prepend(mark);
        walk(p.children, depth + 1);
      } else {
        walk(p.children, depth);
      }
    }
  };
  walk(points, 1);
  return n;
}

/** Where the EPUB has no contents of its own: each chapter by its first heading. */
function markHeadings(out: Document, root: Element): void {
  let n = 0;
  for (const section of root.querySelectorAll(":scope > section.epub-chapter")) {
    const title = cleanText(section.querySelector("h1, h2, h3, h4, h5, h6")?.textContent);
    if (title !== "") section.prepend(epubMark(out, n++, 1, title));
  }
}

// Spec: LIB-37, LIB-39, LIB-40
/**
 * An EPUB, as unpacked, made into an item: its details from its metadata,
 * its chapters in reading order as one safe document with its pictures in
 * it, and its own contents (or, without any, its chapters' headings).
 * Throws `LockedEpubError` for an EPUB locked with DRM.
 */
export function convertEpub(entries: readonly EpubEntry[], maxBytes: number): Epub {
  const files = new Map(entries.map((e) => [e.path, e]));
  if (isLocked(entries.map((e) => e.path), encryptedIn(files))) throw new LockedEpubError();
  const pkg = packageOf(files);
  const details = detailsOf(pkg);

  const out = document.implementation.createHTMLDocument("");
  const root = out.createElement("article");
  root.className = "epub-book";
  const chapters = new Map<string, number>();
  const readable: { path: string; text: string }[] = [];
  for (const path of pkg.spine) {
    const text = lookup(files, path)?.text;
    if (typeof text !== "string" || chapters.has(path)) continue;
    chapters.set(path, readable.length);
    readable.push({ path, text });
  }
  if (readable.length === 0) throw new Error("The EPUB holds no chapters to read.");
  readable.forEach(({ path, text }, i) => root.append(chapterSection(out, i, path, text, chapters, files)));
  if (markContents(out, root, contentsOf(pkg, files), chapters) === 0) markHeadings(out, root);

  const html = sanitizePaper(root.outerHTML);
  if (new TextEncoder().encode(html).length > maxBytes) {
    throw new Error(`The EPUB's text and pictures together are larger than ${Math.round(maxBytes / (1024 * 1024))} MB.`);
  }
  const shown = new DOMParser().parseFromString(html, "text/html").body;
  return { ...details, html, toc: sectionsOf(shown), text: textOf(shown) };
}

// Spec: LIB-39
/** What the EPUB item `itemId` was added from says of itself; null when this device doesn't have it. */
export async function itemEpubDetails(itemId: string): Promise<EpubDetails | null> {
  const entries = await unpackItemEpub(itemId);
  return entries ? detailsOf(packageOf(new Map(entries.map((e) => [e.path, e])))) : null;
}
