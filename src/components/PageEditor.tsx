import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent } from "react";
import { filterSuggestionItems, type BlockNoteEditor } from "@blocknote/core";
import { SideMenuExtension, SuggestionMenu } from "@blocknote/core/extensions";
import type { Transaction } from "@tiptap/pm/state";
import {
  BasicTextStyleButton,
  ColorStyleButton,
  CreateLinkButton,
  DragHandleMenu,
  FormattingToolbar,
  FormattingToolbarController,
  NestBlockButton,
  RemoveBlockItem,
  SideMenu,
  SideMenuController,
  SuggestionMenuController,
  TableCellMergeButton,
  TextAlignButton,
  UnnestBlockButton,
  useBlockNoteEditor,
  useComponentsContext,
  useCreateBlockNote,
  useEditorState,
  useExtensionState,
  type DefaultReactSuggestionItem,
} from "@blocknote/react";
import { BlockNoteView } from "@blocknote/mantine";
import "@blocknote/mantine/style.css";
import { useLocation } from "react-router-dom";
import { fromEditorBlocks, schema, syntaxHighlighter, toEditorBlocks, type BookSchema } from "../blocks";
import { dbId, editorId } from "../blocks/ids";
import {
  beginPendingLibraryImport,
  cancelPendingLibraryImport,
  finishPendingLibraryImport,
  pendingLibraryImportExtension,
  updatePendingLibraryImport,
} from "../blocks/inline/pendingLibraryImport";
import { emptyBackspaceExtension } from "../blocks/emptyBackspace";
import { mobileEnterExtension } from "../blocks/mobileEnter";
import { buildSlashMenuItems } from "../blocks/slashMenu";
import { BookBlockTypeSelect, TurnIntoItem } from "../blocks/turnInto";
import {
  clearRevisitRange,
  findRevisitSpanInEditor,
  isSelectionMarkedRevisit,
  replaceRevisitRangeWithPageLink,
  toggleRevisitMark,
} from "../blocks/inline/revisit";
import { sendInChat } from "../lib/assistantRunner";
import { applySave, createPage, linksToLibrary, loadPage, moveBlockToPage, type LoadedPage } from "../lib/book";
import { linkingPages, planSave, type DocBlock, type Snapshot } from "../lib/bookModel";
import { canSplitChatNow, openChatPane } from "../lib/chatPane";
import { createChat } from "../lib/chats";
import { messageOf } from "../lib/diagnostics";
import { firstImageFile, isAcceptedImageFile } from "../lib/imageModel";
import { saveImageFile } from "../lib/images";
import { findExistingByAddress, importLibraryAddress, importLibraryFiles } from "../lib/libraryImport";
import {
  classifyLibraryAddress,
  isLibraryFile,
  isMentionTriggerAllowed,
  libraryFilesIn,
  mentionAddTitle,
  pendingImportLabel,
  placeLibraryMenuEntries,
  shouldOfferAddInMention,
  type ClassifiedAddress,
} from "../lib/libraryImportModel";
import { itemLinkLine, searchLinkChoices } from "../lib/linkMenu";
import { CurrentPageIdContext } from "../lib/pageContext";
import { usePageIndex } from "../lib/pageIndex";
import { pagePath } from "../lib/navigation";
import { findMatchingPageByTitle, pageTitleForRevisitPhrase } from "../lib/revisitModel";
import { openAddressFromEvent, openInNewTab } from "../lib/tabs";
import { isNewTabEvent } from "../lib/tabsModel";
import { encodeTableData, parseMarkdownTable } from "../lib/tableModel";
import { useReplaceFragment } from "../lib/address";
import { installBlockTouchDrag } from "./blockTouchDrag";
import { registerEditor, setDraggedBlock } from "../lib/editorBridge";
import { setCursorBlock } from "../lib/currentView";
import { useTablesVersion } from "../lib/live";
import { useColorScheme, useEink } from "../lib/theme";
import { handOverLine } from "../lib/drawing";
import type { Point } from "../lib/drawingModel";
import { useStylusSeen } from "../lib/stylus";
import { putKeyboardAway } from "../lib/keyboard";
import { PageTail } from "./PageTail";
import { AddToLibraryDialog } from "./AddToLibraryDialog";
import { LibraryIcon, ParagraphIcon, SubpageIcon } from "./Icons";
import { PagePicker } from "./PagePicker";
import { RevisitPopover, type RevisitPopoverAnchor } from "./RevisitPopover";

/** How long typing pauses before it is saved. */
const SAVE_DELAY_MS = 600;

function sameSnapshot(a: ReadonlyMap<string, Snapshot>, b: ReadonlyMap<string, Snapshot>): boolean {
  if (a.size !== b.size) return false;
  for (const [id, s] of a) {
    const o = b.get(id);
    if (!o || o.type !== s.type || o.parentId !== s.parentId || o.position !== s.position || o.props !== s.props || o.content !== s.content) {
      return false;
    }
  }
  return true;
}

/** A page with nothing typed yet: the editor's one empty paragraph. */
function isBlank(blocks: readonly DocBlock[]): boolean {
  const [only] = blocks;
  return blocks.length === 1 && only !== undefined && only.type === "paragraph" && only.children.length === 0 &&
    (!Array.isArray(only.content) || only.content.length === 0);
}

type BookEditor = BlockNoteEditor<BookSchema["blockSchema"], BookSchema["inlineContentSchema"], BookSchema["styleSchema"]>;

const TEXT_STYLE_NAMES = Object.keys(schema.styleSpecs).filter((name) => name !== "revisit");
const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);
const CLEAR_FORMATTING_SHORTCUT = isMac ? "⌘\\" : "Ctrl+\\";
const REVISIT_SHORTCUT = isMac ? "⌘⇧M" : "Ctrl+Shift+M";

/** True when any character in the selection (or the stored typing marks) carries a text style. */
function hasTextFormatting(editor: BookEditor): boolean {
  return editor.transact((tr) => {
    const { from, to, empty } = tr.selection;
    for (const name of TEXT_STYLE_NAMES) {
      const mark = editor.pmSchema.marks[name];
      if (!mark) continue;
      if (empty) {
        const active = tr.storedMarks ?? tr.selection.$from.marks();
        if (active.some((m) => m.type === mark)) return true;
      } else if (tr.doc.rangeHasMark(from, to, mark)) {
        return true;
      }
    }
    return false;
  });
}

/** Strips all inline text styles (bold, italic, code, colors, …) in one undoable step, keeping links. */
function clearTextFormatting(editor: BookEditor): void {
  editor.transact((tr) => {
    const { from, to, empty } = tr.selection;
    for (const name of TEXT_STYLE_NAMES) {
      const mark = editor.pmSchema.marks[name];
      if (!mark) continue;
      if (!empty) tr.removeMark(from, to, mark);
      tr.removeStoredMark(mark);
    }
  });
}

function ClearFormattingIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M4 7V4h16v3" />
      <path d="M9 20h6" />
      <path d="M13 4 8 20" />
      <path d="m15 15 5 5" />
      <path d="m20 15-5 5" />
    </svg>
  );
}

/** Removes all inline text formatting (including inline code and colours) from the selection. */
function ClearFormattingButton() {
  const Components = useComponentsContext();
  const editor = useBlockNoteEditor(schema);
  const state = useEditorState({
    editor,
    selector: () => {
      if (!editor.isEditable) return undefined;
      const blocks = editor.getSelection()?.blocks ?? [editor.getTextCursorPosition().block];
      if (!blocks.some((b) => b.content !== undefined)) return undefined;
      return { hasFormatting: hasTextFormatting(editor) };
    },
  });
  if (!Components || state === undefined) return null;
  return (
    <Components.FormattingToolbar.Button
      className="bn-button"
      label="Clear formatting"
      mainTooltip="Clear formatting"
      secondaryTooltip={CLEAR_FORMATTING_SHORTCUT}
      isDisabled={!state.hasFormatting}
      icon={<ClearFormattingIcon />}
      onClick={() => {
        editor.focus();
        clearTextFormatting(editor);
      }}
    />
  );
}

function RevisitMarkIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M5 4.5A1.5 1.5 0 0 1 6.5 3h11A1.5 1.5 0 0 1 19 4.5V21l-7-4-7 4V4.5Z" />
      <path d="M10.4 8.2a1.7 1.7 0 0 1 3.3.6c0 1.1-1.7 1.4-1.7 2.4" />
      <circle cx="12" cy="13.8" r="0.6" fill="currentColor" stroke="none" />
    </svg>
  );
}

// Spec: BLK-11
/** Formatting toolbar toggle that marks (or unmarks) the selected phrase to revisit later (`??…??`). */
function RevisitToolbarButton() {
  const Components = useComponentsContext();
  const editor = useBlockNoteEditor(schema);
  const state = useEditorState({
    editor,
    selector: () => {
      if (!editor.isEditable) return undefined;
      const blocks = editor.getSelection()?.blocks ?? [editor.getTextCursorPosition().block];
      if (!blocks.some((b) => b.content !== undefined)) return undefined;
      return { active: isSelectionMarkedRevisit(editor) };
    },
  });
  if (!Components || state === undefined) return null;
  return (
    <Components.FormattingToolbar.Button
      className="bn-button"
      label={state.active ? "Clear revisit mark" : "Mark to revisit"}
      mainTooltip={state.active ? "Clear revisit mark" : "Mark to revisit (or wrap in ??…??)"}
      secondaryTooltip={REVISIT_SHORTCUT}
      isSelected={state.active}
      icon={<RevisitMarkIcon />}
      onClick={() => {
        editor.focus();
        toggleRevisitMark(editor);
      }}
    />
  );
}

/** The "Move to page…" entry of a block's handle menu. */
function MoveToPageItem(props: { onPick: (editorBlockId: string) => void }) {
  const Components = useComponentsContext();
  const editor = useBlockNoteEditor(schema);
  const block = useExtensionState(SideMenuExtension, { editor, selector: (state) => state?.block });
  if (!Components || block === undefined) return null;
  return (
    <Components.Generic.Menu.Item className="bn-menu-item" onClick={() => props.onPick(block.id)}>
      Move to page…
    </Components.Generic.Menu.Item>
  );
}

// Spec: BOOK-7, BOOK-10, BLK-4, BLK-9, BLK-10, BLK-11
/**
 * A page's content in the block editor. Typing is saved a moment after it
 * pauses: only the blocks that changed are written, each with a revision.
 * Changes arriving from elsewhere (sync) are taken in when the editor isn't
 * being typed in, or as soon as it is left.
 */
export function PageEditor(props: { loaded: LoadedPage; editable?: boolean }) {
  const pageId = props.loaded.page.id;
  const pageIndex = usePageIndex();
  const scheme = useColorScheme();
  const snapshot = useRef<Map<string, Snapshot>>(props.loaded.snapshot);
  const chain = useRef<Promise<void>>(Promise.resolve());
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const stale = useRef<LoadedPage | null>(null);
  const editorWrapRef = useRef<HTMLDivElement | null>(null);
  const mountedRef = useRef(true);
  const hasFocusedRef = useRef(false);
  const [moving, setMoving] = useState<string | null>(null);
  const [revisitAnchor, setRevisitAnchor] = useState<RevisitPopoverAnchor | null>(null);
  const [imageProblem, setImageProblem] = useState<string | null>(null);
  const [libraryProblem, setLibraryProblem] = useState<{ message: string; retryAddress?: string } | null>(null);
  const [addLibrary, setAddLibrary] = useState<{ bookmarkId: string; initialAddress: string } | null>(null);
  const addLibraryRef = useRef(addLibrary);
  addLibraryRef.current = addLibrary;
  const [draggingLibrary, setDraggingLibrary] = useState(false);
  const replaceFragmentInPane = useReplaceFragment();
  const editable = props.editable ?? true;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const editor = useCreateBlockNote(
    {
      schema,
      extensions: [syntaxHighlighter, pendingLibraryImportExtension(), mobileEnterExtension(), emptyBackspaceExtension()],
      ...(props.loaded.blocks.length > 0 ? { initialContent: toEditorBlocks(props.loaded.blocks) } : {}),
    },
    [pageId],
  );

  const saveNow = useCallback(async () => {
    const docs = fromEditorBlocks(editor.document);
    if (snapshot.current.size === 0 && isBlank(docs)) return;
    const plan = planSave(pageId, snapshot.current, docs);
    if (plan.writes.length === 0 && plan.removed.length === 0) return;
    snapshot.current = await applySave(pageId, snapshot.current, plan);
  }, [editor, pageId]);

  const flush = useCallback((): Promise<void> => {
    if (timer.current) {
      clearTimeout(timer.current);
      timer.current = null;
    }
    chain.current = chain.current.then(saveNow).catch((e: unknown) => console.error("Saving the page failed", e));
    return chain.current;
  }, [saveNow]);

  const schedule = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => void flush(), SAVE_DELAY_MS);
  }, [flush]);

  // Spec: IMG-4
  /** Saves a pasted or dropped image file and inserts an image block at the cursor. */
  const insertImageFromFile = useCallback(
    async (file: File) => {
      setImageProblem(null);
      try {
        const saved = await saveImageFile(file);
        const block = {
          type: "imageBlock" as const,
          props: {
            imageId: saved.imageId,
            caption: "",
            width: 0,
            naturalWidth: saved.width,
            naturalHeight: saved.height,
          },
        };
        const cursor = (() => {
          try {
            return editor.getTextCursorPosition().block;
          } catch {
            return editor.document[editor.document.length - 1];
          }
        })();
        if (cursor) {
          const empty = cursor.type === "paragraph" && Array.isArray(cursor.content) && cursor.content.length === 0;
          if (empty) {
            editor.replaceBlocks([cursor], [block]);
          } else {
            editor.insertBlocks([block], cursor, "after");
          }
        }
        schedule();
      } catch (err: unknown) {
        setImageProblem(messageOf(err));
      }
    },
    [editor, schedule],
  );

  // Spec: LNK-7
  /** Opens the in-page Add to library dialog, bookmarking the current cursor position. */
  const openAddLibraryDialog = useCallback(
    (initialAddress = "", opts: { appendAtEnd?: boolean } = {}) => {
      if (!editable) return;
      const bookmarkId = beginPendingLibraryImport(editor, {
        visible: false,
        ...(opts.appendAtEnd ? { appendAtEnd: true } : {}),
      });
      setLibraryProblem(null);
      setAddLibrary({ bookmarkId, initialAddress });
    },
    [editable, editor],
  );

  // Spec: LNK-7
  /** Fetches an arXiv paper, web post, or HN thread inline while the author keeps writing. */
  const startInlineAddressImport = useCallback(
    (classified: ClassifiedAddress) => {
      if (!editable) return;
      setLibraryProblem(null);
      const tokenId = beginPendingLibraryImport(editor, {
        label: pendingImportLabel(classified),
        visible: true,
      });
      void importLibraryAddress(classified.raw, (step) => {
        if (mountedRef.current) updatePendingLibraryImport(editor, tokenId, step);
      })
        .then(({ itemId }) => {
          if (!mountedRef.current) return;
          finishPendingLibraryImport(editor, tokenId, [itemId]);
          schedule();
        })
        .catch((err: unknown) => {
          if (!mountedRef.current) return;
          cancelPendingLibraryImport(editor, tokenId);
          setLibraryProblem({ message: messageOf(err), retryAddress: classified.raw });
        });
    },
    [editable, editor, schedule],
  );

  // Spec: LNK-7
  /** Adds dropped PDF or HTML file(s) to the library and links them inline at the drop spot. */
  const addLibraryFilesInline = useCallback(
    (files: File[], dropPos?: number) => {
      if (!editable || files.length === 0) return;
      setLibraryProblem(null);
      const first = files[0];
      const label = files.length === 1 && first ? `Adding ${first.name}…` : `Adding ${files.length} files…`;
      const tokenId = beginPendingLibraryImport(editor, {
        ...(dropPos !== undefined ? { pos: dropPos } : {}),
        label,
        visible: true,
      });
      void importLibraryFiles(files, (step) => {
        if (mountedRef.current) updatePendingLibraryImport(editor, tokenId, step);
      })
        .then(({ itemIds, problems }) => {
          if (!mountedRef.current) return;
          if (itemIds.length > 0) {
            finishPendingLibraryImport(editor, tokenId, itemIds, { moveSelectionAfter: true });
            schedule();
          } else {
            cancelPendingLibraryImport(editor, tokenId);
          }
          if (problems.length > 0) {
            setLibraryProblem({ message: problems.join(" ") });
          }
        })
        .catch((err: unknown) => {
          if (!mountedRef.current) return;
          cancelPendingLibraryImport(editor, tokenId);
          setLibraryProblem({ message: messageOf(err) });
        });
    },
    [editable, editor, schedule],
  );

  // Spec: IMG-4, LNK-7
  // Page-level paste and drag-and-drop for raster images and library PDF/HTML
  // files (ignores events handled inside dedicated block editors).
  useEffect(() => {
    if (!editable) return;
    const wrap = editorWrapRef.current;
    if (!wrap) return;

    const findClipboardImage = (data: DataTransfer | null): File | null => {
      if (!data) return null;
      const fromFiles = firstImageFile(data.files);
      if (fromFiles) return fromFiles;
      for (let i = 0; i < data.items.length; i++) {
        const item = data.items[i];
        if (item && item.kind === "file") {
          const f = item.getAsFile();
          if (f && isAcceptedImageFile(f)) return f;
        }
      }
      return null;
    };

    const hasPotentialImageDrag = (data: DataTransfer | null): boolean => {
      if (!data || !data.types.includes("Files")) return false;
      if (data.items.length === 0) return true;
      for (let i = 0; i < data.items.length; i++) {
        const item = data.items[i];
        if (!item || item.kind !== "file") continue;
        if (item.type === "" || isAcceptedImageFile({ type: item.type, name: "" })) return true;
      }
      return false;
    };

    const hasPotentialLibraryDrag = (data: DataTransfer | null): boolean => {
      if (!data || !data.types.includes("Files")) return false;
      if (data.items.length === 0) return true;
      for (let i = 0; i < data.items.length; i++) {
        const item = data.items[i];
        if (!item || item.kind !== "file") continue;
        if (item.type === "" || isLibraryFile({ type: item.type, name: "" })) return true;
      }
      return false;
    };

    const isExplicitLibraryDrag = (data: DataTransfer | null): boolean => {
      if (!data || !data.types.includes("Files")) return false;
      for (let i = 0; i < data.items.length; i++) {
        const item = data.items[i];
        if (!item || item.kind !== "file" || item.type === "") continue;
        if (isLibraryFile({ type: item.type, name: "" })) return true;
      }
      return false;
    };

    const onPaste = (e: ClipboardEvent) => {
      if (e.target instanceof Element && e.target.closest(".image-block, .lean-block, .chat-block, .math-block-edit, .table-block, .quote-footer, input, textarea")) {
        return;
      }
      const image = findClipboardImage(e.clipboardData);
      if (image) {
        e.preventDefault();
        void insertImageFromFile(image);
        return;
      }
      const pastedLibFiles = libraryFilesIn(e.clipboardData?.files);
      if (pastedLibFiles.length > 0) {
        e.preventDefault();
        addLibraryFilesInline(pastedLibFiles);
        return;
      }
      // Spec: TBL-2
      // Pasting a Markdown table onto a page (outside code blocks) creates a Table block.
      if (e.target instanceof Element && e.target.closest("pre, code, [data-content-type='codeBlock']")) {
        return;
      }
      const plain = e.clipboardData?.getData("text/plain") ?? "";
      const parsedTable = parseMarkdownTable(plain);
      if (!parsedTable) return;
      e.preventDefault();
      const tableBlock = { type: "tableBlock" as const, props: { data: encodeTableData(parsedTable) } };
      const cursor = (() => {
        try {
          return editor.getTextCursorPosition().block;
        } catch {
          return editor.document[editor.document.length - 1];
        }
      })();
      if (cursor) {
        const empty = cursor.type === "paragraph" && Array.isArray(cursor.content) && cursor.content.length === 0;
        if (empty) editor.replaceBlocks([cursor], [tableBlock]);
        else editor.insertBlocks([tableBlock], cursor, "after");
        schedule();
      }
    };

    const onDragOver = (e: DragEvent) => {
      if (e.target instanceof Element && e.target.closest(".image-block, .lean-block, .chat-block, .table-block")) return;
      if (hasPotentialImageDrag(e.dataTransfer) || hasPotentialLibraryDrag(e.dataTransfer)) {
        e.preventDefault();
        if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
        if (isExplicitLibraryDrag(e.dataTransfer)) setDraggingLibrary(true);
      }
    };

    const onDragLeave = (e: DragEvent) => {
      if (!wrap.contains(e.relatedTarget instanceof Node ? e.relatedTarget : null)) {
        setDraggingLibrary(false);
      }
    };

    const onDrop = (e: DragEvent) => {
      setDraggingLibrary(false);
      if (e.target instanceof Element && e.target.closest(".image-block, .lean-block, .chat-block, .table-block")) return;
      const files = e.dataTransfer?.files;
      if (!files || files.length === 0) return;
      const image = firstImageFile(files);
      if (image) {
        e.preventDefault();
        void insertImageFromFile(image);
        return;
      }
      const libFiles = libraryFilesIn(files);
      if (libFiles.length === 0) return;
      e.preventDefault();
      const dropPos = (() => {
        try {
          return editor.prosemirrorView.posAtCoords({ left: e.clientX, top: e.clientY })?.pos;
        } catch {
          return undefined;
        }
      })();
      addLibraryFilesInline(libFiles, dropPos);
    };

    wrap.addEventListener("paste", onPaste);
    wrap.addEventListener("dragover", onDragOver);
    wrap.addEventListener("dragleave", onDragLeave);
    wrap.addEventListener("drop", onDrop);
    return () => {
      wrap.removeEventListener("paste", onPaste);
      wrap.removeEventListener("dragover", onDragOver);
      wrap.removeEventListener("dragleave", onDragLeave);
      wrap.removeEventListener("drop", onDrop);
    };
  }, [addLibraryFilesInline, editable, editor, insertImageFromFile, schedule]);

  /** Shows the page as the database now has it. */
  const apply = useCallback(
    (fresh: LoadedPage) => {
      snapshot.current = fresh.snapshot;
      const blocks = toEditorBlocks(fresh.blocks);
      editor.replaceBlocks(editor.document, blocks.length > 0 ? blocks : [{ type: "paragraph" }]);
    },
    [editor],
  );

  // Save what's pending when leaving the page, and when the app goes to the background.
  useEffect(() => {
    const onHide = () => {
      if (document.visibilityState === "hidden") void flush();
    };
    document.addEventListener("visibilitychange", onHide);
    return () => {
      document.removeEventListener("visibilitychange", onHide);
      void flush();
    };
  }, [flush]);

  // Spec: BLK-4
  /** Moves a block (and what's nested in it) out of this page into another. */
  const moveOut = useCallback(
    async (editorBlockId: string, targetPageId: string) => {
      await flush();
      // Out of the snapshot and the editor first: then neither a save nor a
      // reload set off by the move itself can bring it back or trip over it.
      const gone = new Set<string>();
      const collect = (id: string) => {
        gone.add(id);
        for (const [child, s] of snapshot.current) if (s.parentId === id) collect(child);
      };
      collect(dbId(editorBlockId));
      for (const id of gone) snapshot.current.delete(id);
      if (editor.getBlock(editorBlockId)) editor.removeBlocks([editorBlockId]);
      await moveBlockToPage(dbId(editorBlockId), targetPageId);
    },
    [editor, flush],
  );

  // Offer flushing, moving blocks out, and adding to the library to the rest of the app.
  useEffect(
    () =>
      registerEditor({
        pageId,
        flush,
        moveBlockOut: moveOut,
        ...(editable
          ? { openAddToLibrary: () => openAddLibraryDialog("", { appendAtEnd: !hasFocusedRef.current }) }
          : {}),
      }),
    [editable, flush, moveOut, openAddLibraryDialog, pageId],
  );

  // Take in changes from elsewhere.
  const version = useTablesVersion(["blocks"]);
  useEffect(() => {
    if (version === 0) return;
    let live = true;
    void (async () => {
      await chain.current;
      if (timer.current) return;
      const fresh = await loadPage(pageId);
      if (!live || !fresh || sameSnapshot(fresh.snapshot, snapshot.current)) return;
      if (editor.isFocused() || addLibraryRef.current !== null) stale.current = fresh;
      else apply(fresh);
    })();
    return () => {
      live = false;
    };
  }, [version, pageId, editor, apply]);

  // Remember which block a drag started from, for a drop on the sidebar.
  const block = useExtensionState(SideMenuExtension, { editor, selector: (state) => state?.block });
  const hovered = useRef<string | null>(null);
  hovered.current = block?.id ?? null;
  // Spec: BLK-5
  // A finger drags a block by its handle (HTML drag and drop can't start from one).
  useEffect(
    () =>
      installBlockTouchDrag({
        root: () => editorWrapRef.current,
        blockOfHandle: () => hovered.current,
        move: (id, targetId, placement) => {
          const moved = editor.getBlock(id);
          if (!moved || !editor.getBlock(targetId)) return;
          editor.transact(() => {
            editor.removeBlocks([id]);
            editor.insertBlocks([moved], targetId, placement);
          });
        },
      }),
    [editor],
  );

  useEffect(() => {
    const onDragStart = (e: DragEvent) => {
      const wrap = editorWrapRef.current;
      if (
        e.target instanceof Element &&
        (!wrap || wrap.contains(e.target)) &&
        e.target.closest(".bn-side-menu") &&
        hovered.current
      ) {
        setDraggedBlock({ editorBlockId: hovered.current, pageId });
      }
    };
    const onDragEnd = () => setTimeout(() => setDraggedBlock(null), 0);
    document.addEventListener("dragstart", onDragStart, true);
    document.addEventListener("dragend", onDragEnd, true);
    return () => {
      document.removeEventListener("dragstart", onDragStart, true);
      document.removeEventListener("dragend", onDragEnd, true);
    };
  }, [pageId]);

  // Spec: PAGE-6, LNK-2
  // Scroll the block the address names (`#blk_…`) to the top, once it's
  // there, and again on each navigation (a link to another block of this
  // page, Back). Scrolling itself writes the address past the router.
  const location = useLocation();
  useEffect(() => {
    const target = decodeURIComponent(location.hash.slice(1));
    if (!target) return;
    const scope = (): ParentNode => editorWrapRef.current ?? document;
    const find = () => scope().querySelector(`.bn-editor [data-id="${editorId(target)}"]`);
    const el = find();
    if (!(el instanceof HTMLElement)) return;
    // Found afresh each time: the editor may have redrawn the block meanwhile.
    const align = () => find()?.scrollIntoView({ block: "start" });
    align();
    el.classList.add("block-flash");
    const unflash = setTimeout(() => el.classList.remove("block-flash"), 1600);
    // What's above it may still be laying out (code, maths, page blocks):
    // keep it at the top for a moment, until the author scrolls themselves.
    const ro = new ResizeObserver(align);
    const mainEl = editorWrapRef.current?.closest(".main") ?? document.querySelector(".main");
    const root = mainEl?.firstElementChild;
    if (root) ro.observe(root);
    const stop = () => ro.disconnect();
    const settle = setTimeout(stop, 2000);
    const events = ["wheel", "touchstart", "keydown", "pointerdown"] as const;
    for (const e of events) window.addEventListener(e, stop, { once: true, passive: true });
    return () => {
      stop();
      clearTimeout(settle);
      clearTimeout(unflash);
      el.classList.remove("block-flash");
      for (const e of events) window.removeEventListener(e, stop);
    };
  }, [editor, location.key, location.hash]);

  // Spec: PAGE-6, APP-10, APP-23
  // Where the page is scrolled to goes in the address: the innermost block at
  // the top of the view, or nothing at the page's top.
  useEffect(() => {
    const main = editorWrapRef.current?.closest(".main") ?? document.querySelector(".main");
    if (!(main instanceof HTMLElement)) return;
    let frame = 0;
    const onScroll = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        if (!location.pathname.startsWith(`/page/${pageId}`)) return;
        if (main.scrollTop < 40) {
          replaceFragmentInPane("");
          return;
        }
        const line = main.getBoundingClientRect().top + 8;
        let best: HTMLElement | null = null;
        const scope = editorWrapRef.current ?? main;
        for (const el of scope.querySelectorAll<HTMLElement>(".bn-editor .bn-block-outer[data-id]")) {
          const b = el.getBoundingClientRect();
          if (b.bottom <= line) continue;
          // Blocks come in document order, a block before those nested in it:
          // the last one across the line is the innermost.
          if (b.top <= line) {
            best = el;
            continue;
          }
          best ??= el;
          break;
        }
        const id = best?.dataset["id"];
        if (id) replaceFragmentInPane(dbId(id));
      });
    };
    main.addEventListener("scroll", onScroll, { passive: true });
    // Content above can grow or shrink without a scroll (a save, a sync, code
    // being highlighted): the block at the top changes then too.
    const ro = new ResizeObserver(onScroll);
    if (main.firstElementChild) ro.observe(main.firstElementChild);
    return () => {
      main.removeEventListener("scroll", onScroll);
      ro.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [location.pathname, pageId, replaceFragmentInPane]);

  const slashItems = useCallback(
    async (query: string): Promise<DefaultReactSuggestionItem[]> =>
      filterSuggestionItems(buildSlashMenuItems(editor, flush, () => openAddLibraryDialog()), query),
    [editor, flush, openAddLibraryDialog],
  );

  // Don't let `/` inside an `@` URL or old-style arXiv ID (`@https://…`, `@hep-th/9901001`) hijack the `@` menu.
  const shouldOpenSlash = useCallback(() => {
    const state = editor.getExtension(SuggestionMenu)?.store.state;
    return !(state?.show && state.triggerCharacter === "@");
  }, [editor]);

  // Don't open `@` mentions inside email addresses like `alice@example.com`.
  const shouldOpenAt = useCallback((tr: Transaction) => {
    const { $from } = tr.selection;
    const before = $from.parent.textBetween(Math.max(0, $from.parentOffset - 1), $from.parentOffset);
    return isMentionTriggerAllowed(before);
  }, []);

  // Spec: LNK-1, LNK-2, LNK-4, LNK-5, LNK-7
  const linkItems = useCallback(
    async (query: string): Promise<DefaultReactSuggestionItem[]> => {
      const classified = classifyLibraryAddress(query);
      const [choices, existingByAddress] = await Promise.all([
        searchLinkChoices(query, pageId),
        classified ? findExistingByAddress(classified) : Promise.resolve(null),
      ]);

      const filteredChoices = existingByAddress
        ? choices.filter((c) => !(c.target.kind === "libraryLink" && c.target.itemId === existingByAddress.id))
        : choices;

      const mappedChoices: DefaultReactSuggestionItem[] = filteredChoices.map((c) => ({
        title: c.title,
        subtext: c.subtext,
        group: c.group,
        icon: c.group === "Library" ? <LibraryIcon /> : c.group === "Blocks" ? <ParagraphIcon /> : <SubpageIcon />,
        onItemClick: () =>
          editor.insertInlineContent([
            c.target.kind === "pageLink"
              ? { type: "pageLink", props: { pageId: c.target.pageId, blockId: c.target.blockId } }
              : { type: "libraryLink", props: { itemId: c.target.itemId } },
            " ",
          ]),
      }));

      let top: DefaultReactSuggestionItem | undefined;
      if (existingByAddress) {
        const links = await linksToLibrary();
        const details = itemLinkLine(existingByAddress, linkingPages(links.get(existingByAddress.id) ?? []));
        top = {
          title: existingByAddress.title || "Untitled",
          subtext: details ? `Already in library · ${details}` : "Already in library",
          group: "Library",
          icon: <LibraryIcon />,
          onItemClick: () =>
            editor.insertInlineContent([{ type: "libraryLink", props: { itemId: existingByAddress.id } }, " "]),
        };
      } else if (classified && editable) {
        top = {
          title: mentionAddTitle(classified),
          subtext: "Add to library and link here",
          group: "Library",
          icon: <LibraryIcon />,
          onItemClick: () => startInlineAddressImport(classified),
        };
      }

      const addAction: DefaultReactSuggestionItem | undefined =
        editable && shouldOfferAddInMention(query, choices.length)
          ? {
              title: "Add to library…",
              subtext: "arXiv ID, web address, or PDF/HTML file",
              group: "Library",
              icon: <LibraryIcon />,
              onItemClick: () => openAddLibraryDialog(classified ? classified.raw : ""),
            }
          : undefined;

      return placeLibraryMenuEntries(mappedChoices, {
        ...(top ? { top } : {}),
        ...(addAction ? { addAction } : {}),
      });
    },
    [editable, editor, openAddLibraryDialog, pageId, startInlineAddressImport],
  );

  // Spec: DRAW-10, DRAW-11
  // Below the last block, on a device a stylus has been used on and on e-ink: a drawing without the keyboard.
  const stylusSeen = useStylusSeen();
  const eink = useEink();
  const offersDrawing = stylusSeen || eink;
  const addDrawing = useCallback(
    (line: Point[] | null) => {
      const doc = editor.document;
      const last = doc[doc.length - 1];
      if (!last) return;
      // An empty last line stays last, to type on after.
      const blank = last.type === "paragraph" && last.children.length === 0 && (!Array.isArray(last.content) || last.content.length === 0);
      const id = crypto.randomUUID();
      if (line) handOverLine(dbId(id), line);
      editor.insertBlocks([{ id, type: "drawing", props: {} }], last, blank ? "before" : "after");
      // Spec: DRAW-12
      putKeyboardAway();
    },
    [editor],
  );

  // `Ctrl+\` / `⌘\` clears inline text formatting (bold, italic, code, colors) on the selection.
  useEffect(() => {
    if (!editable) return;
    const wrap = editorWrapRef.current;
    if (!wrap) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key === "\\") {
        if (!editor.isFocused()) return;
        e.preventDefault();
        clearTextFormatting(editor);
      }
    };
    wrap.addEventListener("keydown", onKeyDown);
    return () => wrap.removeEventListener("keydown", onKeyDown);
  }, [editable, editor]);

  const formattingToolbar = useMemo(
    () =>
      function BookFormattingToolbar() {
        return (
          <FormattingToolbar>
            <BookBlockTypeSelect key="blockTypeSelect" />
            <TableCellMergeButton key="tableCellMergeButton" />
            <BasicTextStyleButton basicTextStyle="bold" key="boldStyleButton" />
            <BasicTextStyleButton basicTextStyle="italic" key="italicStyleButton" />
            <BasicTextStyleButton basicTextStyle="underline" key="underlineStyleButton" />
            <BasicTextStyleButton basicTextStyle="strike" key="strikeStyleButton" />
            <BasicTextStyleButton basicTextStyle="code" key="codeStyleButton" />
            <RevisitToolbarButton key="revisitStyleButton" />
            <TextAlignButton textAlignment="left" key="textAlignLeftButton" />
            <TextAlignButton textAlignment="center" key="textAlignCenterButton" />
            <TextAlignButton textAlignment="right" key="textAlignRightButton" />
            <ColorStyleButton key="colorStyleButton" />
            <ClearFormattingButton key="clearFormattingButton" />
            <NestBlockButton key="nestBlockButton" />
            <UnnestBlockButton key="unnestBlockButton" />
            <CreateLinkButton key="createLinkButton" />
          </FormattingToolbar>
        );
      },
    [],
  );

  // Spec: BLK-11
  const onEditorClick = useCallback(
    (e: ReactMouseEvent<HTMLDivElement>) => {
      if (!editable || e.button !== 0 || e.metaKey || e.ctrlKey || e.altKey) return;
      if (!(e.target instanceof Element)) return;
      const markEl = e.target.closest("mark[data-revisit], [data-style-type='revisit']");
      if (!(markEl instanceof HTMLElement)) return;
      const domSel = typeof window !== "undefined" ? window.getSelection() : null;
      if (domSel && !domSel.isCollapsed) return;
      try {
        const pos = editor.prosemirrorView.posAtDOM(markEl, 0);
        const span = findRevisitSpanInEditor(editor, pos);
        if (!span) return;
        const r = markEl.getBoundingClientRect();
        setRevisitAnchor({
          ...span,
          rect: { left: r.left, top: r.top, bottom: r.bottom, width: r.width },
        });
      } catch {
        // Ignore clicks if view isn't mounted yet.
      }
    },
    [editable, editor],
  );

  useEffect(() => {
    if (!revisitAnchor) return;
    const main = editorWrapRef.current?.closest(".main");
    if (!main) return;
    const close = () => setRevisitAnchor(null);
    main.addEventListener("scroll", close, { passive: true });
    return () => main.removeEventListener("scroll", close);
  }, [revisitAnchor]);

  const existingRevisitPage = useMemo(
    () => (revisitAnchor ? findMatchingPageByTitle(pageIndex.titles, revisitAnchor.phrase) : null),
    [pageIndex.titles, revisitAnchor],
  );

  const handleTurnRevisitIntoPage = useCallback(
    (e: ReactMouseEvent<HTMLButtonElement>) => {
      if (!revisitAnchor) return;
      const anchor = revisitAnchor;
      const existing = existingRevisitPage;
      const openBg = isNewTabEvent(e);
      setRevisitAnchor(null);
      if (existing) {
        replaceRevisitRangeWithPageLink(editor, anchor.from, anchor.to, existing.pageId);
        schedule();
        if (openBg) openInNewTab(pagePath(existing.pageId), { activate: false });
        return;
      }
      const nextTitle = pageTitleForRevisitPhrase(anchor.phrase);
      void (async () => {
        const newPageId = await createPage(pageId, nextTitle);
        replaceRevisitRangeWithPageLink(editor, anchor.from, anchor.to, newPageId);
        await flush();
        if (openBg) openInNewTab(pagePath(newPageId), { activate: false });
        else openAddressFromEvent(pagePath(newPageId));
      })();
    },
    [editor, existingRevisitPage, flush, pageId, revisitAnchor, schedule],
  );

  const handleAskAiAboutRevisit = useCallback(() => {
    if (!revisitAnchor) return;
    const anchor = revisitAnchor;
    setRevisitAnchor(null);
    void (async () => {
      const chatId = await createChat();
      const splitSide = canSplitChatNow();
      const chatEditorId = crypto.randomUUID();
      const targetBlock =
        (anchor.editorBlockId ? editor.getBlock(anchor.editorBlockId) : undefined) ??
        editor.document[editor.document.length - 1];
      if (targetBlock) {
        editor.insertBlocks(
          [{ id: chatEditorId, type: "chatBlock", props: { chatId, collapsed: splitSide, refs: "[]" } }],
          targetBlock,
          "after",
        );
      }
      await flush();
      if (splitSide) {
        openChatPane({ chatId, pageId, blockId: dbId(chatEditorId), refs: [] });
      }
      void sendInChat(
        chatId,
        `Explain "${anchor.phrase}" in the context of this page and help me flesh out notes on it.`,
        { pageId },
      );
    })();
  }, [editor, flush, pageId, revisitAnchor]);

  const handleClearRevisit = useCallback(() => {
    if (!revisitAnchor) return;
    clearRevisitRange(editor, revisitAnchor.from, revisitAnchor.to);
    schedule();
    setRevisitAnchor(null);
    requestAnimationFrame(() => editor.focus());
  }, [editor, revisitAnchor, schedule]);

  const dragHandleMenu = useMemo(
    () =>
      function BookDragHandleMenu() {
        return (
          <DragHandleMenu>
            <TurnIntoItem />
            <RemoveBlockItem>Delete</RemoveBlockItem>
            <MoveToPageItem onPick={setMoving} />
          </DragHandleMenu>
        );
      },
    [],
  );

  return (
    <CurrentPageIdContext.Provider value={pageId}>
      <div
        ref={editorWrapRef}
        className={draggingLibrary ? "page-editor-wrap dropping-library" : "page-editor-wrap"}
        onClick={onEditorClick}
      >
        {imageProblem ? (
          <p className="image-block-problem" role="alert">
            {imageProblem}{" "}
            <button type="button" className="image-block-dismiss" onClick={() => setImageProblem(null)}>
              Dismiss
            </button>
          </p>
        ) : null}
        {libraryProblem ? (
          <p className="image-block-problem" role="alert">
            {libraryProblem.message}{" "}
            {libraryProblem.retryAddress ? (
              <>
                <button
                  type="button"
                  className="image-block-dismiss"
                  onClick={() => openAddLibraryDialog(libraryProblem.retryAddress)}
                >
                  Open Add to library…
                </button>{" "}
              </>
            ) : null}
            <button type="button" className="image-block-dismiss" onClick={() => setLibraryProblem(null)}>
              Dismiss
            </button>
          </p>
        ) : null}
        <BlockNoteView
          editor={editor}
          editable={editable}
          theme={scheme}
          formattingToolbar={false}
          slashMenu={false}
          sideMenu={false}
          onChange={() => {
            setRevisitAnchor(null);
            schedule();
          }}
          onSelectionChange={() => {
            if (editor.isFocused()) hasFocusedRef.current = true;
            // Spec: ATL-1
            try {
              setCursorBlock(dbId(editor.getTextCursorPosition().block.id));
            } catch {
              setCursorBlock(null);
            }
          }}
          onBlur={() => {
            if (addLibraryRef.current !== null) return;
            const s = stale.current;
            stale.current = null;
            if (s) void flush().then(() => apply(s));
          }}
        >
          <FormattingToolbarController formattingToolbar={formattingToolbar} />
          <SuggestionMenuController triggerCharacter="/" getItems={slashItems} shouldOpen={shouldOpenSlash} />
          <SuggestionMenuController triggerCharacter="@" getItems={linkItems} shouldOpen={shouldOpenAt} />
          <SideMenuController sideMenu={(p) => <SideMenu {...p} dragHandleMenu={dragHandleMenu} />} />
        </BlockNoteView>
        {editable && offersDrawing ? <PageTail onDrawing={addDrawing} /> : null}
      </div>
      {revisitAnchor !== null ? (
        <RevisitPopover
          anchor={revisitAnchor}
          existingPage={existingRevisitPage}
          onTurnIntoPage={handleTurnRevisitIntoPage}
          onAskAi={handleAskAiAboutRevisit}
          onClear={handleClearRevisit}
          onClose={() => setRevisitAnchor(null)}
        />
      ) : null}
      {addLibrary !== null ? (
        <AddToLibraryDialog
          initialAddress={addLibrary.initialAddress}
          onAdded={(itemIds) => {
            const { bookmarkId } = addLibrary;
            finishPendingLibraryImport(editor, bookmarkId, itemIds, { moveSelectionAfter: true });
            schedule();
            setAddLibrary(null);
            requestAnimationFrame(() => editor.focus());
          }}
          onClose={() => {
            const { bookmarkId } = addLibrary;
            setAddLibrary(null);
            cancelPendingLibraryImport(editor, bookmarkId);
            requestAnimationFrame(() => editor.focus());
          }}
        />
      ) : null}
      {moving !== null ? (
        <PagePicker
          title="Move block to page"
          exclude={pageId}
          onClose={() => setMoving(null)}
          onPick={(target) => {
            const id = moving;
            setMoving(null);
            void moveOut(id, target);
          }}
        />
      ) : null}
    </CurrentPageIdContext.Provider>
  );
}
