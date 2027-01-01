// What the open pages' editors offer the rest of the app: finishing saves
// before something reads a page (the assistant, a page/tab switch), and moving
// a block out to another page (a block dropped on the sidebar, including when
// two pages are open side by side in split screen).

interface OpenEditor {
  pageId: string;
  /** Resolves once everything typed so far is saved. */
  flush: () => Promise<void>;
  /** Moves a block (by the editor's id) out of this page into another. */
  moveBlockOut: (editorBlockId: string, targetPageId: string) => Promise<void>;
  /** Opens the in-page "Add to library" dialog to add and link an item on this page. */
  openAddToLibrary?: () => void;
}

interface OpenTitle {
  pageId: string;
  flush: () => Promise<void>;
}

const editors = new Set<OpenEditor>();
const titles = new Set<OpenTitle>();
let lastActiveEditor: OpenEditor | null = null;

/** The block being dragged by its handle, while it is. */
let dragged: { editorBlockId: string; pageId: string } | null = null;

export function registerEditor(e: OpenEditor): () => void {
  editors.add(e);
  lastActiveEditor = e;
  return () => {
    editors.delete(e);
    if (lastActiveEditor === e) {
      let fallback: OpenEditor | null = null;
      for (const item of editors) fallback = item;
      lastActiveEditor = fallback;
    }
  };
}

export function registerTitleFlusher(t: OpenTitle): () => void {
  titles.add(t);
  return () => {
    titles.delete(t);
  };
}

export async function flushOpenEditor(): Promise<void> {
  await Promise.all([...[...titles].map((t) => t.flush()), ...[...editors].map((e) => e.flush())]);
}

export function setDraggedBlock(d: { editorBlockId: string; pageId: string } | null): void {
  dragged = d;
}

export function draggedBlock(): { editorBlockId: string; pageId: string } | null {
  return dragged;
}

export function openPageAddToLibrary(pageId?: string): void {
  if (pageId) {
    for (const e of editors) {
      if (e.pageId === pageId && e.openAddToLibrary) {
        e.openAddToLibrary();
        return;
      }
    }
  }
  lastActiveEditor?.openAddToLibrary?.();
}

// Spec: BLK-4
/** Moves the dragged block into `targetPageId`, if a block is being dragged from another page. */
export async function dropDraggedBlockOn(targetPageId: string): Promise<boolean> {
  const d = dragged;
  dragged = null;
  if (!d || d.pageId === targetPageId) return false;
  let source: OpenEditor | null = null;
  for (const e of editors) {
    if (e.pageId === d.pageId) {
      source = e;
      break;
    }
  }
  if (!source) return false;
  await source.moveBlockOut(d.editorBlockId, targetPageId);
  return true;
}
