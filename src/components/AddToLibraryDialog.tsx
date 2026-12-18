// ---------------------------------------------------------------------------
// Modal dialog for adding a library item directly from a page (or quote
// attribution) without leaving it (LNK-7): accepts an arXiv ID, web/PDF URL,
// Hacker News thread URL, or one or more PDF/EPUB/HTML files (picked or dropped).
// ---------------------------------------------------------------------------

import { useEffect, useMemo, useRef, useState } from "react";
import { messageOf } from "../lib/diagnostics";
import { KIND_NAMES, type LibraryItem } from "../lib/library";
import { findExistingByAddress, importLibraryAddress, importLibraryFiles } from "../lib/libraryImport";
import {
  addressActionLabel,
  classifyLibraryAddress,
  LIBRARY_FILE_ACCEPT,
  libraryFilesIn,
} from "../lib/libraryImportModel";

// Spec: LNK-7
/** Adds a paper, post, thread, or PDF/EPUB/HTML file to the library and returns its id(s) to link inline. */
export function AddToLibraryDialog(props: {
  initialAddress?: string;
  onAdded: (itemIds: string[]) => void;
  onClose: () => void;
}) {
  const [address, setAddress] = useState(props.initialAddress ?? "");
  const [existing, setExisting] = useState<LibraryItem | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [problems, setProblems] = useState<string[]>([]);
  const [partialIds, setPartialIds] = useState<string[]>([]);
  const [dragging, setDragging] = useState(false);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const addressInputRef = useRef<HTMLInputElement>(null);
  const onCloseRef = useRef(props.onClose);
  onCloseRef.current = props.onClose;
  const busyRef = useRef(busy);
  busyRef.current = busy;

  const classified = useMemo(() => classifyLibraryAddress(address), [address]);

  // Check locally whether the typed arXiv ID / URL is already in the library.
  useEffect(() => {
    if (!classified) {
      setExisting(null);
      return;
    }
    let live = true;
    void findExistingByAddress(classified)
      .then((found) => {
        if (live) setExisting(found);
      })
      .catch(() => {
        if (live) setExisting(null);
      });
    return () => {
      live = false;
    };
  }, [classified]);

  // Close on Escape when idle.
  useEffect(() => {
    addressInputRef.current?.focus();
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && busyRef.current === null) {
        e.preventDefault();
        e.stopPropagation();
        onCloseRef.current();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, []);

  const submitAddress = async () => {
    if (busy !== null || !classified) return;
    setProblems([]);
    if (existing) {
      props.onAdded([existing.id]);
      return;
    }
    let addedId: string | null = null;
    try {
      const { itemId } = await importLibraryAddress(address, setBusy);
      addedId = itemId;
    } catch (e) {
      setProblems([messageOf(e)]);
    } finally {
      setBusy(null);
    }
    if (addedId !== null) props.onAdded([addedId]);
  };

  const addFiles = async (files: File[]) => {
    if (busy !== null || files.length === 0) return;
    setProblems([]);
    let finishedIds: string[] | null = null;
    try {
      const { itemIds, problems: issues } = await importLibraryFiles(files, setBusy);
      if (issues.length === 0 && itemIds.length > 0) {
        finishedIds = [...partialIds, ...itemIds];
      } else {
        if (itemIds.length > 0) {
          setPartialIds((prev) => [...prev, ...itemIds]);
        }
        setProblems(issues);
      }
    } finally {
      setBusy(null);
    }
    if (finishedIds !== null) props.onAdded(finishedIds);
  };

  const canSubmitAddress = busy === null && classified !== null;
  const submitLabel = existing ? "Link existing" : addressActionLabel(classified);

  return (
    <div
      className="dialog-backdrop"
      onClick={() => {
        if (busy === null) props.onClose();
      }}
    >
      <div
        className={dragging ? "dialog add-library-dialog dropping" : "dialog add-library-dialog"}
        role="dialog"
        aria-modal="true"
        aria-label="Add to library"
        onClick={(e) => e.stopPropagation()}
        onDragOver={(e) => {
          if (busy !== null) return;
          if (e.dataTransfer.types.includes("Files")) {
            e.preventDefault();
            e.stopPropagation();
            e.dataTransfer.dropEffect = "copy";
            setDragging(true);
          }
        }}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget instanceof Node ? e.relatedTarget : null)) {
            setDragging(false);
          }
        }}
        onDrop={(e) => {
          setDragging(false);
          if (busy !== null) return;
          if (!e.dataTransfer.types.includes("Files")) return;
          e.preventDefault();
          e.stopPropagation();
          const all = [...e.dataTransfer.files];
          const accepted = libraryFilesIn(all);
          void addFiles(accepted.length > 0 ? accepted : all);
        }}
      >
        <h2>Add to library</h2>
        <form
          className="arxiv-form"
          onSubmit={(e) => {
            e.preventDefault();
            void submitAddress();
          }}
        >
          <input
            ref={addressInputRef}
            value={address}
            onChange={(e) => setAddress(e.target.value)}
            placeholder="arXiv number or web address"
            aria-label="arXiv number or web address"
            inputMode="url"
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            disabled={busy !== null}
          />
          <button type="submit" className="button-primary" disabled={!canSubmitAddress}>
            {submitLabel}
          </button>
        </form>
        {existing ? (
          <p className="add-library-existing muted">
            Already in library: <strong>{existing.title || "Untitled"}</strong> ({KIND_NAMES[existing.kind]}
            {existing.year ? ` · ${existing.year}` : ""})
          </p>
        ) : null}
        <div className="library-add-divider" aria-hidden>
          <span>or</span>
        </div>
        <button
          type="button"
          className="library-add-file"
          disabled={busy !== null}
          onClick={() => fileInputRef.current?.click()}
        >
          Add PDF, EPUB or HTML file…
        </button>
        <input
          ref={fileInputRef}
          type="file"
          accept={LIBRARY_FILE_ACCEPT}
          multiple
          hidden
          onChange={(e) => {
            const files = [...(e.target.files ?? [])];
            e.target.value = "";
            void addFiles(files);
          }}
        />
        <p className="library-add-hint muted">Or drop PDF, EPUB or HTML files here.</p>
        {busy ? (
          <p className="add-library-status muted" aria-live="polite">
            <span className="spinner" aria-hidden /> {busy}
          </p>
        ) : null}
        {problems.map((p) => (
          <p key={p} className="library-problem" role="alert">
            {p}
          </p>
        ))}
        <div className="dialog-actions">
          {partialIds.length > 0 ? (
            <button
              type="button"
              className="button-primary"
              disabled={busy !== null}
              onClick={() => props.onAdded(partialIds)}
            >
              Link {partialIds.length} added
            </button>
          ) : null}
          <button type="button" disabled={busy !== null} onClick={props.onClose}>
            Cancel
          </button>
        </div>
      </div>
    </div>
  );
}
