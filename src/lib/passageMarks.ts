// ---------------------------------------------------------------------------
// Passages of the library's texts marked to revisit (LIB-47, HOME-9): read
// and written through the store, and laid over an item's text as it's shown.
// A passage is found by its words (`passageMarkModel.ts`), so a mark shows
// wherever its passage is, also in a text fetched again; one whose words are
// gone doesn't show in the text, but stays on the start page.
// ---------------------------------------------------------------------------

import { useEffect, useState } from "react";
import { nowIso, store } from "./db";
import { messageOf, note } from "./diagnostics";
import { newId } from "./ids";
import { useTablesVersion } from "./live";
import { findPassage, indexText, positionOf, selectorOf, type PassageSelector, type TextIndex } from "./passageMarkModel";
import { LibraryMarkRowsSchema, ListedMarkRowsSchema } from "./schemas";

export interface PassageMark extends PassageSelector {
  id: string;
  itemId: string;
  note: string | null;
}

export interface ListedPassageMark extends PassageMark {
  itemTitle: string;
}

/** The tables marks are read from: screens showing them refresh when they change (here or by sync). */
const MARK_TABLES = ["library_marks"] as const;

// Spec: LIB-47
export async function loadMarks(itemId: string): Promise<PassageMark[]> {
  const rows = LibraryMarkRowsSchema.parse(await store({ op: "library_marks", itemId }));
  return rows.map((r) => ({ id: r.id, itemId: r.item_id, exact: r.exact, prefix: r.prefix, suffix: r.suffix, note: r.note }));
}

// Spec: LIB-47
/** An item's marks, kept current; null until read. */
export function useMarks(itemId: string): PassageMark[] | null {
  const version = useTablesVersion(MARK_TABLES);
  const [marks, setMarks] = useState<PassageMark[] | null>(null);
  useEffect(() => {
    let live = true;
    void loadMarks(itemId).then(
      (m) => {
        if (live) setMarks(m);
      },
      (e: unknown) => note("error", "library", "Couldn't read the passages marked to revisit", messageOf(e)),
    );
    return () => {
      live = false;
    };
  }, [itemId, version]);
  return marks;
}

// Spec: LIB-47
/** Marks a passage; its id. */
export async function markPassage(itemId: string, passage: PassageSelector): Promise<string> {
  const id = newId("library_marks");
  const at = nowIso();
  await store({ op: "mark_passage", mark: { id, itemId, ...passage, note: null, createdAt: at, updatedAt: at } });
  return id;
}

// Spec: LIB-47
/** Writes a mark's note; an empty one is none. */
export async function noteMark(id: string, text: string): Promise<void> {
  const trimmed = text.trim();
  await store({ op: "note_mark", id, note: trimmed === "" ? null : trimmed, at: nowIso() });
}

// Spec: LIB-47
export async function clearMark(id: string): Promise<void> {
  await store({ op: "clear_mark", id });
}

// Spec: HOME-9
/** Every passage marked to revisit, the latest changed first, kept current. */
export function useMarksToRevisit(): ListedPassageMark[] | null {
  const version = useTablesVersion([...MARK_TABLES, "library_items"]);
  const [marks, setMarks] = useState<ListedPassageMark[] | null>(null);
  useEffect(() => {
    let live = true;
    void store({ op: "marks_to_revisit" }).then(
      (raw) => {
        if (!live) return;
        const rows = ListedMarkRowsSchema.parse(raw);
        setMarks(rows.map((r) => ({ id: r.id, itemId: r.item_id, itemTitle: r.item_title, exact: r.exact, prefix: r.prefix, suffix: r.suffix, note: r.note })));
      },
      (e: unknown) => note("error", "home", "Couldn't read the passages marked to revisit", messageOf(e)),
    );
    return () => {
      live = false;
    };
  }, [version]);
  return marks;
}

/** Where an item's text opens at a passage. */
export function markPath(itemId: string, markId: string): string {
  return `/library/${itemId}?view=text#${markId}`;
}

// ---------------------------------------------------------------------------
// In the text
// ---------------------------------------------------------------------------

/** The class of the elements a mark is drawn with; the first of a mark's carries its id. */
export const MARK_CLASS = "passage-mark";

interface DomIndex extends TextIndex {
  nodes: Text[];
}

function domIndex(root: Element): DomIndex {
  const nodes: Text[] = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) if (n instanceof Text) nodes.push(n);
  return { nodes, ...indexText(nodes.map((n) => n.data)) };
}

/** Where a boundary of a DOM range falls in the index's text. */
function boundary(index: DomIndex, node: Node, offset: number): number {
  if (node instanceof Text) {
    const i = index.nodes.indexOf(node);
    return i >= 0 ? positionOf(index, i, offset) : index.text.length;
  }
  // Where the first text at or after the boundary begins.
  const at = document.createRange();
  at.setStart(node, offset);
  for (let i = 0; i < index.nodes.length; i++) {
    const t = index.nodes[i];
    if (t && at.comparePoint(t, 0) >= 0) return index.starts[i] ?? index.text.length;
  }
  return index.text.length;
}

// Spec: LIB-47
/** The passage a selection in `root` holds, or null when it's outside it or only space. */
export function passageOfRange(root: Element, range: Range): PassageSelector | null {
  if (!root.contains(range.commonAncestorContainer)) return null;
  const index = domIndex(root);
  return selectorOf(index.text, boundary(index, range.startContainer, range.startOffset), boundary(index, range.endContainer, range.endOffset));
}

/** Text that can't be wrapped: in maths or drawings (a `<mark>` there breaks them), or between a table's cells. */
function unwrappable(t: Text): boolean {
  const parent = t.parentElement;
  if (!parent) return true;
  if (parent.closest("math, svg")) return true;
  return /^(TABLE|TBODY|THEAD|TFOOT|TR|COLGROUP)$/.test(parent.tagName) || t.data.trim() === "";
}

/** Takes the marks drawn in `root` away, leaving its text as it was. */
function unmark(root: Element): void {
  for (const m of [...root.querySelectorAll(`mark.${MARK_CLASS}`)]) {
    const parent = m.parentNode;
    if (!parent) continue;
    while (m.firstChild) parent.insertBefore(m.firstChild, m);
    parent.removeChild(m);
    parent.normalize();
  }
}

// Spec: LIB-47
/** Draws `marks` over the text in `root` (those drawn before taken away first); the ids of those whose passage was found. */
export function drawMarks(root: Element, marks: readonly PassageMark[]): Set<string> {
  unmark(root);
  const found = new Set<string>();
  // Found all first: drawing one splits the text the others are found in.
  const index = domIndex(root);
  const places: { mark: PassageMark; start: number; end: number }[] = [];
  for (const mark of marks) {
    const at = findPassage(index.text, mark);
    if (at) places.push({ mark, ...at });
  }
  // Each text node's part in each passage, then wrapped from the last, so earlier offsets hold.
  const parts: { node: Text; from: number; to: number; mark: PassageMark }[] = [];
  for (const { mark, start, end } of places) {
    for (let i = 0; i < index.nodes.length; i++) {
      const node = index.nodes[i];
      const kept = index.offsets[i] ?? [];
      const first = index.starts[i] ?? 0;
      if (!node || kept.length === 0 || first >= end || first + kept.length <= start) continue;
      const a = Math.max(start, first) - first;
      const b = Math.min(end, first + kept.length) - first - 1;
      const from = kept[a];
      const to = kept[b];
      if (from === undefined || to === undefined) continue;
      parts.push({ node, from, to: to + 1, mark });
    }
  }
  const byNode = new Map<Text, typeof parts>();
  for (const p of parts) byNode.set(p.node, [...(byNode.get(p.node) ?? []), p]);
  for (const [node, ps] of byNode) {
    if (unwrappable(node)) continue;
    // The later part first, so the earlier offsets hold; a part overlapping one drawn is left out.
    ps.sort((x, y) => y.from - x.from);
    let rest = node;
    for (const p of ps) {
      if (p.to > rest.length) continue;
      if (p.to < rest.length) rest.splitText(p.to);
      const inner = p.from > 0 ? rest.splitText(p.from) : rest;
      const el = document.createElement("mark");
      el.className = MARK_CLASS;
      el.dataset["mark"] = p.mark.id;
      if (p.mark.note) el.classList.add("noted");
      inner.parentNode?.insertBefore(el, inner);
      el.appendChild(inner);
      found.add(p.mark.id);
      if (p.from > 0) {
        const before = el.previousSibling;
        if (before instanceof Text) rest = before;
      }
    }
  }
  // The first of each mark's carries its id, so the address can go to it.
  for (const id of found) {
    const first = root.querySelector(`mark.${MARK_CLASS}[data-mark="${CSS.escape(id)}"]`);
    if (first) first.id = id;
  }
  return found;
}
