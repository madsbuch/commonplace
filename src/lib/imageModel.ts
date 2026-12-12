// ---------------------------------------------------------------------------
// Pure model helpers for image blocks (IMG-1 to IMG-5): magic-byte format
// detection, width clamping, file filtering, and Markdown formatting.
// Kept free of DOM/Tauri imports so unit tests exercise it directly.
// ---------------------------------------------------------------------------

// Spec: IMG-3
/** `image.max-file-size` in the spec. */
export const MAX_IMAGE_MB = 25;
export const MAX_IMAGE_BYTES = MAX_IMAGE_MB * 1024 * 1024;

// Spec: IMG-3
/** Supported raster image formats (SVG is intentionally excluded). */
export const ACCEPTED_IMAGE_TYPES = [
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/avif",
] as const;
export type ImageMediaType = (typeof ACCEPTED_IMAGE_TYPES)[number];

export const IMAGE_FILE_ACCEPT =
  "image/png,image/jpeg,image/gif,image/webp,image/avif,.png,.jpg,.jpeg,.gif,.webp,.avif";

export const MIN_IMAGE_WIDTH_PCT = 20;
export const MAX_IMAGE_WIDTH_PCT = 100;

const ACCEPTED_EXT = /\.(png|jpe?g|gif|webp|avif)$/i;

function matchAscii(bytes: Uint8Array, offset: number, text: string): boolean {
  if (bytes.length < offset + text.length) return false;
  for (let i = 0; i < text.length; i++) {
    if (bytes[offset + i] !== text.charCodeAt(i)) return false;
  }
  return true;
}

// Spec: IMG-3
/**
 * Detects a supported raster image format from its magic bytes, mirroring
 * `src-tauri/src/images.rs::detect_image_type`. Rejects SVG and unknown files.
 */
export function detectImageType(bytes: Uint8Array): ImageMediaType | null {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (matchAscii(bytes, 0, "GIF87a") || matchAscii(bytes, 0, "GIF89a")) {
    return "image/gif";
  }
  if (bytes.length >= 12 && matchAscii(bytes, 0, "RIFF") && matchAscii(bytes, 8, "WEBP")) {
    return "image/webp";
  }
  if (bytes.length >= 12 && matchAscii(bytes, 4, "ftyp")) {
    if (matchAscii(bytes, 8, "avif") || matchAscii(bytes, 8, "avis")) {
      return "image/avif";
    }
    const boxLen =
      (((bytes[0] ?? 0) << 24) >>> 0) +
      ((bytes[1] ?? 0) << 16) +
      ((bytes[2] ?? 0) << 8) +
      (bytes[3] ?? 0);
    const end = Math.min(boxLen, bytes.length, 64);
    for (let pos = 16; pos + 4 <= end; pos += 4) {
      if (matchAscii(bytes, pos, "avif") || matchAscii(bytes, pos, "avis")) {
        return "image/avif";
      }
    }
  }
  return null;
}

// Spec: IMG-1
/**
 * Clamps a stored display width percentage. `0` means automatic (fit up to
 * full column width); positive numbers clamp to `20..100`.
 */
export function clampImageWidth(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return 0;
  return Math.round(Math.min(MAX_IMAGE_WIDTH_PCT, Math.max(MIN_IMAGE_WIDTH_PCT, value)));
}

/** A positive integer pixel dimension, or `0` when unknown. */
export function positivePixelDim(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return 0;
  return Math.round(value);
}

/** Whether a browser File looks like a supported raster image (before byte inspection). */
export function isAcceptedImageFile(file: { type: string; name: string }): boolean {
  const mime = file.type.toLowerCase();
  if (ACCEPTED_IMAGE_TYPES.some((t) => t === mime)) return true;
  if (mime === "" || mime === "application/octet-stream") {
    return ACCEPTED_EXT.test(file.name);
  }
  return false;
}

/** Picks the first supported raster image file from a FileList / iterable, or null. */
export function firstImageFile(files: ArrayLike<File> | null | undefined): File | null {
  if (!files) return null;
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    if (f && isAcceptedImageFile(f)) return f;
  }
  return null;
}

// Spec: IMG-1, ATL-13
/**
 * Markdown representation of an image block (for page reading / export).
 * Includes the block's TypeID so the assistant can call `view_image(block_id)`.
 */
export function imageToMarkdown(blockId: string, imageId: string, caption: string): string {
  const cleanCaption = caption.replace(/[\r\n]+/g, " ").trim();
  if (!imageId) {
    return cleanCaption ? `[Empty image: ${cleanCaption}]` : "[Empty image]";
  }
  const alt = (cleanCaption || "Image").replace(/\]/g, "\\]");
  return `![${alt}](image:${blockId})`;
}
