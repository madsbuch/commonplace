// ---------------------------------------------------------------------------
// The pure part of reading an EPUB (LIB-37 to LIB-40): where a link inside
// it leads, whether it's locked, the year its date gives, and the anchors
// its chapters and contents take in the HTML version made from it. Free of
// the DOM, so the unit tests exercise it directly; epub.ts does the rest.
// ---------------------------------------------------------------------------

import { z } from "zod";

// Spec: keel.JSN-3
/** A file inside an EPUB, as Rust hands it over (`epub_unpack`): markup as text, pictures as base64. */
export const EpubEntrySchema = z.object({
  path: z.string(),
  text: z.string().nullable(),
  data: z.string().nullable(),
});
export type EpubEntry = z.infer<typeof EpubEntrySchema>;

export function parseEpubEntries(raw: unknown): EpubEntry[] {
  return z.array(EpubEntrySchema).parse(raw);
}

export function parseOptionalEpubEntries(raw: unknown): EpubEntry[] | null {
  return z.array(EpubEntrySchema).nullable().parse(raw);
}

export const EPUB_MEDIA_TYPE = "application/epub+zip";

// Spec: LIB-2
/** Whether a file is an EPUB, by its type or, where that says nothing, its name. */
export function isEpubFile(file: { type: string; name: string }): boolean {
  const type = file.type.split(";")[0]?.trim().toLowerCase() ?? "";
  return type === EPUB_MEDIA_TYPE || /\.epub$/i.test(file.name);
}

/** A link's file and fragment: `ch2.xhtml#note-3` → `ch2.xhtml`, `note-3`. */
export function splitHref(href: string): { path: string; fragment: string | null } {
  const hash = href.indexOf("#");
  const path = (hash === -1 ? href : href.slice(0, hash)).split("?")[0] ?? "";
  const fragment = hash === -1 ? null : href.slice(hash + 1);
  return { path, fragment: fragment === "" ? null : fragment };
}

function decoded(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** The id a link's fragment names, percent-escapes undone. */
export function fragmentId(fragment: string): string {
  return decoded(fragment);
}

/** Whether `href` leaves the EPUB (`https:`, `mailto:` and the like). */
export function isExternal(href: string): boolean {
  return /^[a-z][a-z0-9+.-]*:/i.test(href.trim());
}

// Spec: LIB-37
/**
 * The path inside the zip that `href`, written in the file at `from`, leads
 * to: relative to that file's folder, `..` climbing, percent-escapes undone,
 * the fragment left off. An empty path is the file itself.
 */
export function resolvePath(from: string, href: string): string {
  const { path } = splitHref(href.trim());
  if (path === "") return from;
  const parts = path.startsWith("/") ? [] : from.split("/").slice(0, -1);
  for (const part of decoded(path).split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return parts.join("/");
}

/** The anchor of chapter `i` (its place in the reading order) in the HTML version. */
export function chapterAnchor(i: number): string {
  return `c${i}`;
}

/** The anchor that the id `id` inside chapter `i` takes: ids of different chapters may be the same. */
export function anchorIn(i: number, id: string): string {
  return `c${i}-${id}`;
}

/** The anchor of the `n`th entry of the EPUB's contents (its mark). */
export function contentsAnchor(n: number): string {
  return `toc-${n}`;
}

// Spec: LIB-39
/** The year an EPUB's date gives (`2004`, `2004-05-01`, `May 2004`), when it's a year books have. */
export function yearOf(date: string | null | undefined): number | null {
  const m = /(?:^|\D)(\d{4})(?:\D|$)/.exec(date ?? "");
  const y = m?.[1] ? Number(m[1]) : null;
  return y !== null && y >= 1400 && y <= 2200 ? y : null;
}

/** "  Mary   Shelley " → "Mary Shelley". */
export function cleanText(s: string | null | undefined): string {
  return (s ?? "").replace(/\s+/g, " ").trim();
}

/** The media type a picture inside an EPUB is served as, by its name. */
export function pictureType(path: string): string {
  const ext = path.toLowerCase().split(".").pop() ?? "";
  if (ext === "jpg" || ext === "jpeg") return "image/jpeg";
  if (ext === "svg") return "image/svg+xml";
  return `image/${ext}`;
}

/** Fonts' algorithms of obfuscation: IDPF's and Adobe's. A font hidden this way is no lock on what's read. */
const FONT_OBFUSCATION = ["http://www.idpf.org/2008/embedding", "http://ns.adobe.com/pdf/enc#RC"];

function isFont(path: string): boolean {
  return /\.(otf|ttf|woff2?|eot)$/i.test(path);
}

/** What `META-INF/encryption.xml` says is encrypted: each resource's path and how. */
export interface Encrypted {
  uri: string;
  algorithm: string;
}

// Spec: LIB-40
/**
 * Whether an EPUB is locked with DRM: a licence of Readium LCP's or Apple's
 * beside it, or anything but its fonts encrypted (Adobe's DRM encrypts its
 * chapters). Fonts obfuscated or encrypted are no lock on what's read: the
 * HTML version keeps no fonts.
 */
export function isLocked(paths: readonly string[], encrypted: readonly Encrypted[]): boolean {
  if (paths.some((p) => /^META-INF\/(license\.lcpl|sinf\.xml)$/i.test(p))) return true;
  return encrypted.some((e) => !FONT_OBFUSCATION.includes(e.algorithm.trim()) && !isFont(decoded(e.uri)));
}

/** Why a locked EPUB isn't added. */
export const LOCKED_MESSAGE = "The EPUB is locked with DRM, so it can't be read in the app: only DRM-free EPUBs can be added.";
