// ---------------------------------------------------------------------------
// Image block binary storage client (IMG-2, IMG-3, IMG-5, ATL-13): saves and
// reads image files in `block_images` through Rust IPC (base64 both ways so
// desktop and Android behave identically), caches object URLs in memory, and
// downscales images on demand for the assistant's `view_image` tool.
// ---------------------------------------------------------------------------

import { invoke } from "@tauri-apps/api/core";
import { newId } from "./ids";
import { detectImageType, MAX_IMAGE_BYTES, MAX_IMAGE_MB, type ImageMediaType } from "./imageModel";
import { bytesOf } from "./library";
import { notifyTablesChanged } from "./live";
import { ReadImageSchema, SavedImageSchema } from "./schemas";

export const IMAGE_TABLES = ["block_images"] as const;

export interface LoadedImage {
  url: string;
  mediaType: string;
  width: number | null;
  height: number | null;
}

export interface StoredImageResult {
  imageId: string;
  mediaType: ImageMediaType;
  width: number;
  height: number;
}

const urlCache = new Map<string, LoadedImage>();
const inflight = new Map<string, Promise<LoadedImage | null>>();

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error ?? new Error("The image couldn't be read"));
    reader.onload = () => {
      const url = typeof reader.result === "string" ? reader.result : "";
      const comma = url.indexOf(",");
      resolve(comma >= 0 ? url.slice(comma + 1) : url);
    };
    reader.readAsDataURL(blob);
  });
}

async function measureImage(blob: Blob): Promise<{ width: number; height: number } | null> {
  if (typeof createImageBitmap === "function") {
    try {
      const bmp = await createImageBitmap(blob);
      const dims = { width: bmp.width, height: bmp.height };
      bmp.close();
      if (dims.width > 0 && dims.height > 0) return dims;
    } catch {
      // Fall through to HTMLImageElement decoding.
    }
  }
  if (typeof Image === "undefined" || typeof URL === "undefined") return null;
  const objectUrl = URL.createObjectURL(blob);
  try {
    return await new Promise<{ width: number; height: number } | null>((resolve) => {
      const img = new Image();
      img.onload = () => resolve(img.naturalWidth > 0 && img.naturalHeight > 0 ? { width: img.naturalWidth, height: img.naturalHeight } : null);
      img.onerror = () => resolve(null);
      img.src = objectUrl;
    });
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

// Spec: IMG-2, IMG-3, IMG-5
/**
 * Validates `file`, measures its natural dimensions, stores it under a fresh
 * `img_…` TypeID in `block_images`, and pre-warms the in-memory object URL cache.
 */
export async function saveImageFile(file: Blob): Promise<StoredImageResult> {
  if (file.size <= 0) {
    throw new Error("The image file is empty.");
  }
  if (file.size > MAX_IMAGE_BYTES) {
    throw new Error(`The image is larger than ${MAX_IMAGE_MB} MB.`);
  }
  const head = new Uint8Array(await file.slice(0, 64).arrayBuffer());
  const mediaType = detectImageType(head);
  if (!mediaType) {
    throw new Error("Unsupported image format — use PNG, JPEG, GIF, WebP, or AVIF.");
  }

  const typedBlob = new Blob([file], { type: mediaType });
  const dims = await measureImage(typedBlob);
  const imageId = newId("block_images");
  const data = await blobToBase64(typedBlob);

  const saved = SavedImageSchema.parse(
    await invoke("image_save", {
      id: imageId,
      data,
      width: dims?.width ?? null,
      height: dims?.height ?? null,
    }),
  );

  if (typeof URL !== "undefined" && typeof URL.createObjectURL === "function") {
    urlCache.set(saved.id, {
      url: URL.createObjectURL(typedBlob),
      mediaType: saved.mediaType,
      width: saved.width,
      height: saved.height,
    });
  }
  notifyTablesChanged(IMAGE_TABLES);

  return {
    imageId: saved.id,
    mediaType,
    width: saved.width ?? dims?.width ?? 0,
    height: saved.height ?? dims?.height ?? 0,
  };
}

// Spec: IMG-2
/**
 * Loads an image block's file into a cached `blob:` URL, or `null` when it
 * has not synced to this device yet (uncached so sync arrival retries cleanly).
 */
export async function loadImage(imageId: string): Promise<LoadedImage | null> {
  if (!imageId) return null;
  const cached = urlCache.get(imageId);
  if (cached) return cached;

  const existing = inflight.get(imageId);
  if (existing) return existing;

  const promise = (async (): Promise<LoadedImage | null> => {
    const raw: unknown = await invoke("image_read", { id: imageId });
    const row = ReadImageSchema.nullable().parse(raw);
    if (!row) return null;
    const bytes = bytesOf(row.data);
    const copy = new Uint8Array(bytes.length);
    copy.set(bytes);
    const blob = new Blob([copy], { type: row.mediaType });
    const loaded: LoadedImage = {
      url: URL.createObjectURL(blob),
      mediaType: row.mediaType,
      width: row.width,
      height: row.height,
    };
    urlCache.set(imageId, loaded);
    return loaded;
  })().finally(() => {
    inflight.delete(imageId);
  });

  inflight.set(imageId, promise);
  return promise;
}

// Spec: ATL-8, ATL-13
/**
 * Reads an image as a `data:` URL scaled down to at most `maxWidth` pixels wide
 * so the assistant can inspect it without oversending megabytes.
 */
export async function readImageDataUrl(imageId: string, maxWidth: number): Promise<string | null> {
  if (!imageId) return null;
  const raw: unknown = await invoke("image_read", { id: imageId });
  const row = ReadImageSchema.nullable().parse(raw);
  if (!row) return null;

  const fallback = `data:${row.mediaType};base64,${row.data}`;
  if (typeof document === "undefined" || typeof Image === "undefined") return fallback;

  const bytes = bytesOf(row.data);
  const copy = new Uint8Array(bytes.length);
  copy.set(bytes);
  const blob = new Blob([copy], { type: row.mediaType });
  const objectUrl = URL.createObjectURL(blob);
  try {
    const img = await new Promise<HTMLImageElement | null>((resolve) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => resolve(null);
      el.src = objectUrl;
    });
    if (!img || img.naturalWidth <= 0 || img.naturalHeight <= 0) return fallback;
    if (img.naturalWidth <= maxWidth && (row.mediaType === "image/png" || row.mediaType === "image/jpeg" || row.mediaType === "image/webp")) {
      return fallback;
    }
    const scale = Math.min(1, maxWidth / img.naturalWidth);
    const width = Math.max(1, Math.round(img.naturalWidth * scale));
    const height = Math.max(1, Math.round(img.naturalHeight * scale));
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) return fallback;
    ctx.drawImage(img, 0, 0, width, height);
    return canvas.toDataURL("image/png");
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}
