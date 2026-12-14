// ---------------------------------------------------------------------------
// An image block in the editor (IMG-1 to IMG-6): empty dropzone to pick, drop,
// or paste an image (or, on a phone, take a photo); populated view with
// drag-to-resize handles, hover Zoom & Replace actions, editable caption, live
// sync loading, and fullscreen lightbox.
// ---------------------------------------------------------------------------

import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { messageOf } from "../lib/diagnostics";
import { clampImageWidth, firstImageFile, IMAGE_FILE_ACCEPT, MAX_IMAGE_MB } from "../lib/imageModel";
import { IMAGE_TABLES, loadImage, saveImageFile, type LoadedImage } from "../lib/images";
import { useTablesVersion } from "../lib/live";
import { isAndroid } from "../lib/sync";
import { ImageIcon } from "./Icons";

export interface ImageBlockPatch {
  imageId?: string;
  caption?: string;
  width?: number;
  naturalWidth?: number;
  naturalHeight?: number;
}

const ZoomIcon = () => (
  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7" />
  </svg>
);

const ReplaceIcon = () => (
  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <path d="M21 12a9 9 0 0 0-15.5-6.3L3 8" />
    <path d="M3 3v5h5" />
    <path d="M3 12a9 9 0 0 0 15.5 6.3L21 16" />
    <path d="M16 16h5v5" />
  </svg>
);

const CameraIcon = () => (
  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <path d="M4 8h3l1.5-2.5h7L17 8h3a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V9a1 1 0 0 1 1-1Z" />
    <circle cx="12" cy="13" r="3.5" />
  </svg>
);

// Spec: IMG-6
// A phone takes a picture: Android's web view opens the camera for a file
// input that asks for `image/*` with `capture` (and falls back to the file
// picker where no camera app answers). Computers have no such input.
const canTakePhoto = isAndroid();

const CloseIcon = () => (
  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.9} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <path d="M18 6 6 18M6 6l12 12" />
  </svg>
);

function clipboardImageFile(data: DataTransfer | null): File | null {
  if (!data) return null;
  const fromFiles = firstImageFile(data.files);
  if (fromFiles) return fromFiles;
  for (let i = 0; i < data.items.length; i++) {
    const item = data.items[i];
    if (item && item.kind === "file") {
      const f = item.getAsFile();
      if (f && firstImageFile([f])) return f;
    }
  }
  return null;
}

// Spec: IMG-1, IMG-2, IMG-3, IMG-4, IMG-5, IMG-6
export function ImageBlock(props: {
  imageId: string;
  caption: string;
  width: number;
  naturalWidth: number;
  naturalHeight: number;
  editable: boolean;
  onChange: (patch: ImageBlockPatch) => void;
}) {
  const { imageId, editable, onChange } = props;
  const imagesVersion = useTablesVersion(IMAGE_TABLES);

  const [loaded, setLoaded] = useState<LoadedImage | null>(null);
  const [loadState, setLoadState] = useState<"idle" | "loading" | "ready" | "missing" | "error">("idle");
  const [busy, setBusy] = useState(false);
  const [draggingOver, setDraggingOver] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [caption, setCaption] = useState(props.caption);
  const [captionFocused, setCaptionFocused] = useState(false);
  const [draftWidth, setDraftWidth] = useState<number | null>(null);
  const [lightboxOpen, setLightboxOpen] = useState(false);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const cameraInputRef = useRef<HTMLInputElement | null>(null);
  const frameRef = useRef<HTMLDivElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const captionInputRef = useRef<HTMLInputElement | null>(null);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  const resizeDrag = useRef<{
    side: "left" | "right";
    startX: number;
    startPx: number;
    framePx: number;
    lastPct: number;
  } | null>(null);

  // Sync external caption updates (e.g. undo/redo or sync) when not actively typing.
  useEffect(() => {
    if (!captionFocused) setCaption(props.caption);
  }, [props.caption, captionFocused]);

  // Load image blob URL whenever `imageId` changes or `block_images` syncs in.
  useEffect(() => {
    if (!imageId) {
      setLoaded(null);
      setLoadState("idle");
      return;
    }
    let cancelled = false;
    setLoadState("loading");
    void loadImage(imageId)
      .then((res) => {
        if (cancelled) return;
        if (res) {
          setLoaded(res);
          setLoadState("ready");
        } else {
          setLoaded(null);
          setLoadState("missing");
        }
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setLoaded(null);
        setLoadState("error");
        setProblem(`Couldn't load image: ${messageOf(err)}`);
      });
    return () => {
      cancelled = true;
    };
  }, [imageId, imagesVersion]);

  // Isolate caption input keyboard/clipboard events from ProseMirror.
  useEffect(() => {
    const el = captionInputRef.current;
    if (!el) return;
    const stop = (e: Event) => e.stopPropagation();
    const onKeyDown = (e: KeyboardEvent) => {
      e.stopPropagation();
      if (e.key === "Enter" || e.key === "Escape") {
        e.preventDefault();
        el.blur();
      }
    };
    el.addEventListener("keydown", onKeyDown);
    el.addEventListener("keypress", stop);
    el.addEventListener("keyup", stop);
    el.addEventListener("beforeinput", stop);
    el.addEventListener("paste", stop);
    el.addEventListener("cut", stop);
    el.addEventListener("copy", stop);
    return () => {
      el.removeEventListener("keydown", onKeyDown);
      el.removeEventListener("keypress", stop);
      el.removeEventListener("keyup", stop);
      el.removeEventListener("beforeinput", stop);
      el.removeEventListener("paste", stop);
      el.removeEventListener("cut", stop);
      el.removeEventListener("copy", stop);
    };
  }, [imageId, editable]);

  // Close zoom lightbox on Escape.
  useEffect(() => {
    if (!lightboxOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setLightboxOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [lightboxOpen]);

  async function handleFile(file: Blob): Promise<void> {
    if (!editable || busy) return;
    setProblem(null);
    setBusy(true);
    try {
      // Spec: IMG-5
      // Replacing stores under a fresh id so revisions keep old images.
      const saved = await saveImageFile(file);
      onChangeRef.current({
        imageId: saved.imageId,
        naturalWidth: saved.width,
        naturalHeight: saved.height,
      });
    } catch (err: unknown) {
      setProblem(messageOf(err));
    } finally {
      setBusy(false);
    }
  }

  function onFilePicked(e: React.ChangeEvent<HTMLInputElement>): void {
    const file = e.currentTarget.files?.[0];
    e.currentTarget.value = "";
    if (file) void handleFile(file);
  }

  function onDragOver(e: React.DragEvent<HTMLDivElement>): void {
    if (!editable) return;
    if (e.dataTransfer.types.includes("Files")) {
      e.preventDefault();
      e.stopPropagation();
      e.dataTransfer.dropEffect = "copy";
      setDraggingOver(true);
    }
  }

  function onDragLeave(e: React.DragEvent<HTMLDivElement>): void {
    if (!e.currentTarget.contains(e.relatedTarget instanceof Node ? e.relatedTarget : null)) {
      setDraggingOver(false);
    }
  }

  function onDrop(e: React.DragEvent<HTMLDivElement>): void {
    setDraggingOver(false);
    if (!editable) return;
    const files = e.dataTransfer.files;
    if (files.length === 0) return;
    e.preventDefault();
    e.stopPropagation();
    const image = firstImageFile(files);
    if (!image) {
      setProblem("Unsupported image format — use PNG, JPEG, GIF, WebP, or AVIF.");
      return;
    }
    void handleFile(image);
  }

  function onDropzonePaste(e: React.ClipboardEvent<HTMLDivElement>): void {
    if (!editable) return;
    const image = clipboardImageFile(e.clipboardData);
    if (!image) return;
    e.preventDefault();
    e.stopPropagation();
    void handleFile(image);
  }

  function startResize(side: "left" | "right", e: React.PointerEvent<HTMLButtonElement>): void {
    if (!editable) return;
    e.preventDefault();
    e.stopPropagation();
    const frame = frameRef.current;
    const stage = stageRef.current;
    if (!frame || !stage) return;
    const framePx = frame.getBoundingClientRect().width;
    const startPx = stage.getBoundingClientRect().width;
    if (framePx <= 0) return;
    const startPct = clampImageWidth((startPx / framePx) * 100);
    resizeDrag.current = { side, startX: e.clientX, startPx, framePx, lastPct: startPct };
    setDraftWidth(startPct);
    e.currentTarget.setPointerCapture(e.pointerId);
  }

  function moveResize(e: React.PointerEvent<HTMLButtonElement>): void {
    const drag = resizeDrag.current;
    if (!drag) return;
    e.preventDefault();
    e.stopPropagation();
    const dx = e.clientX - drag.startX;
    // The stage is centered inside the frame, so moving one edge shifts width by 2×dx.
    const delta = drag.side === "right" ? dx * 2 : -dx * 2;
    const nextPct = clampImageWidth(((drag.startPx + delta) / drag.framePx) * 100);
    drag.lastPct = nextPct;
    setDraftWidth(nextPct);
  }

  function finishResize(e: React.PointerEvent<HTMLButtonElement>): void {
    const drag = resizeDrag.current;
    if (!drag) return;
    e.preventDefault();
    e.stopPropagation();
    resizeDrag.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    const finalWidth = drag.lastPct;
    setDraftWidth(null);
    if (finalWidth !== props.width) {
      onChangeRef.current({ width: finalWidth });
    }
  }

  function resetWidth(e: React.MouseEvent<HTMLButtonElement>): void {
    if (!editable) return;
    e.preventDefault();
    e.stopPropagation();
    if (props.width !== 0) {
      onChangeRef.current({ width: 0 });
    }
  }

  const activeWidth = draftWidth ?? clampImageWidth(props.width);
  const naturalW = loaded?.width ?? props.naturalWidth;
  const naturalH = loaded?.height ?? props.naturalHeight;
  const aspectStyle =
    naturalW > 0 && naturalH > 0
      ? { aspectRatio: `${naturalW} / ${naturalH}`, maxWidth: `${naturalW}px` }
      : undefined;

  return (
    <div
      className={`image-block${draggingOver ? " dragging" : ""}`}
      contentEditable={false}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      <input
        ref={fileInputRef}
        type="file"
        accept={IMAGE_FILE_ACCEPT}
        className="image-block-file-input"
        aria-label="Choose image file"
        onChange={onFilePicked}
      />
      {canTakePhoto ? (
        <input
          ref={cameraInputRef}
          type="file"
          accept="image/*"
          capture="environment"
          className="image-block-file-input"
          aria-label="Take a photo"
          onChange={onFilePicked}
        />
      ) : null}

      {!imageId ? (
        editable ? (
          <div
            className="image-block-dropzone"
            role="button"
            tabIndex={0}
            aria-label="Add an image"
            onClick={() => fileInputRef.current?.click()}
            onKeyDown={(e) => {
              e.stopPropagation();
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                fileInputRef.current?.click();
              }
            }}
            onPaste={onDropzonePaste}
          >
            <span className="image-block-dropzone-icon">
              <ImageIcon />
            </span>
            <span className="image-block-dropzone-title">
              {busy ? "Saving image…" : draggingOver ? "Drop image here" : "Add an image"}
            </span>
            <span className="image-block-dropzone-hint">
              {canTakePhoto ? "Tap to choose" : "Click to choose, drop a file, or paste"} · PNG, JPEG, GIF, WebP, AVIF up to {MAX_IMAGE_MB} MB
            </span>
            {canTakePhoto && !busy ? (
              <button
                type="button"
                className="image-block-take-photo"
                onClick={(e) => {
                  e.stopPropagation();
                  cameraInputRef.current?.click();
                }}
              >
                <CameraIcon />
                Take photo
              </button>
            ) : null}
          </div>
        ) : (
          <div className="image-block-empty-readonly">Empty image block</div>
        )
      ) : (
        <figure className="image-block-figure">
          <div ref={frameRef} className="image-block-frame">
            <div
              ref={stageRef}
              className={`image-block-stage${activeWidth > 0 ? " sized" : ""}${draftWidth !== null ? " resizing" : ""}`}
              style={activeWidth > 0 ? { width: `${activeWidth}%` } : undefined}
            >
              {loaded ? (
                <img
                  className="image-block-img"
                  src={loaded.url}
                  alt={caption || "Image"}
                  draggable={false}
                  onClick={() => setLightboxOpen(true)}
                />
              ) : (
                <div className="image-block-placeholder" style={aspectStyle}>
                  <span>
                    {loadState === "missing"
                      ? "Waiting for image to sync from another device…"
                      : loadState === "error"
                        ? "Image couldn't be loaded"
                        : "Loading image…"}
                  </span>
                </div>
              )}

              {loaded ? (
                <div className="image-block-actions">
                  <button
                    type="button"
                    className="image-block-action"
                    title="Zoom image"
                    aria-label="Zoom image"
                    onClick={(e) => {
                      e.stopPropagation();
                      setLightboxOpen(true);
                    }}
                  >
                    <ZoomIcon />
                  </button>
                  {editable ? (
                    <button
                      type="button"
                      className="image-block-action"
                      title="Replace image"
                      aria-label="Replace image"
                      disabled={busy}
                      onClick={(e) => {
                        e.stopPropagation();
                        fileInputRef.current?.click();
                      }}
                    >
                      <ReplaceIcon />
                    </button>
                  ) : null}
                  {editable && canTakePhoto ? (
                    <button
                      type="button"
                      className="image-block-action"
                      title="Replace with a photo"
                      aria-label="Replace with a photo"
                      disabled={busy}
                      onClick={(e) => {
                        e.stopPropagation();
                        cameraInputRef.current?.click();
                      }}
                    >
                      <CameraIcon />
                    </button>
                  ) : null}
                </div>
              ) : null}

              {editable && loaded ? (
                <>
                  <button
                    type="button"
                    className="image-block-handle left"
                    aria-label="Resize image from left edge"
                    title="Drag to resize · Double-click to reset"
                    onPointerDown={(e) => startResize("left", e)}
                    onPointerMove={moveResize}
                    onPointerUp={finishResize}
                    onPointerCancel={finishResize}
                    onDoubleClick={resetWidth}
                    onClick={(e) => e.stopPropagation()}
                  />
                  <button
                    type="button"
                    className="image-block-handle right"
                    aria-label="Resize image from right edge"
                    title="Drag to resize · Double-click to reset"
                    onPointerDown={(e) => startResize("right", e)}
                    onPointerMove={moveResize}
                    onPointerUp={finishResize}
                    onPointerCancel={finishResize}
                    onDoubleClick={resetWidth}
                    onClick={(e) => e.stopPropagation()}
                  />
                </>
              ) : null}

              {draftWidth !== null ? (
                <span className="image-block-size-pill" aria-live="polite">
                  {draftWidth}%
                </span>
              ) : null}
            </div>
          </div>

          {editable ? (
            <figcaption className={`image-block-caption-wrap${caption ? " has-text" : ""}`}>
              <input
                ref={captionInputRef}
                type="text"
                className="image-block-caption-input"
                value={caption}
                placeholder="Add a caption…"
                aria-label="Image caption"
                onFocus={() => setCaptionFocused(true)}
                onBlur={() => setCaptionFocused(false)}
                onChange={(e) => {
                  const next = e.currentTarget.value;
                  setCaption(next);
                  onChangeRef.current({ caption: next });
                }}
              />
            </figcaption>
          ) : caption ? (
            <figcaption className="image-block-caption-text">{caption}</figcaption>
          ) : null}
        </figure>
      )}

      {problem ? (
        <p className="image-block-problem" role="alert">
          {problem}{" "}
          <button type="button" className="image-block-dismiss" onClick={() => setProblem(null)}>
            Dismiss
          </button>
        </p>
      ) : null}

      {lightboxOpen && loaded
        ? createPortal(
            <div
              className="image-lightbox"
              role="dialog"
              aria-modal="true"
              aria-label={caption || "Zoomed image"}
              onClick={() => setLightboxOpen(false)}
            >
              <button
                type="button"
                className="image-lightbox-close"
                aria-label="Close zoomed image"
                onClick={(e) => {
                  e.stopPropagation();
                  setLightboxOpen(false);
                }}
              >
                <CloseIcon />
              </button>
              <figure className="image-lightbox-figure" onClick={(e) => e.stopPropagation()}>
                <img className="image-lightbox-img" src={loaded.url} alt={caption || "Image"} />
                {caption ? <figcaption className="image-lightbox-caption">{caption}</figcaption> : null}
              </figure>
            </div>,
            document.body,
          )
        : null}
    </div>
  );
}
