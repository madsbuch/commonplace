//! An image block's file (`block_images` in `src/db/schema.ts`), byte for byte.
//! Keyed by its own TypeID (`img_…`) rather than the block's id so replacing
//! an image leaves earlier page revisions intact. Bytes cross IPC as standard
//! base64 both ways so desktop and Android share the exact same path.

use base64::Engine as _;
use crate::db::Db;
use crate::schema::block_images;
use diesel::prelude::*;
use serde::Serialize;

// Spec: IMG-3
/// `image.max-file-size` in the spec.
pub const MAX_IMAGE_BYTES: usize = 25 * 1024 * 1024;

/// Bytes from the base64 the frontend sends (standard alphabet, padded).
pub fn decode(data: &str) -> Result<Vec<u8>, String> {
    if data.len() > MAX_IMAGE_BYTES / 3 * 4 + 4 {
        return Err(format!("the image is larger than {} MB", MAX_IMAGE_BYTES / (1024 * 1024)));
    }
    base64::engine::general_purpose::STANDARD
        .decode(data.trim())
        .map_err(|e| format!("the image didn't arrive intact: {e}"))
}

/// Bytes as base64 for the frontend.
pub fn encode(bytes: &[u8]) -> String {
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

// Spec: IMG-3
/// Identifies a supported raster image from its magic bytes, rejecting SVG and
/// other active or unknown formats.
pub fn detect_image_type(bytes: &[u8]) -> Option<&'static str> {
    if bytes.len() >= 8 && bytes[..8] == [0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a] {
        return Some("image/png");
    }
    if bytes.len() >= 3 && bytes[0] == 0xff && bytes[1] == 0xd8 && bytes[2] == 0xff {
        return Some("image/jpeg");
    }
    if bytes.len() >= 6 && (&bytes[..6] == b"GIF87a" || &bytes[..6] == b"GIF89a") {
        return Some("image/gif");
    }
    if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return Some("image/webp");
    }
    if bytes.len() >= 12 && &bytes[4..8] == b"ftyp" {
        let major = &bytes[8..12];
        if major == b"avif" || major == b"avis" {
            return Some("image/avif");
        }
        let box_len = u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]) as usize;
        let end = box_len.min(bytes.len()).min(64);
        if end >= 16 {
            for chunk in bytes[16..end].chunks_exact(4) {
                if chunk == b"avif" || chunk == b"avis" {
                    return Some("image/avif");
                }
            }
        }
    }
    None
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedImage {
    pub id: String,
    pub media_type: String,
    pub bytes: usize,
    pub width: Option<i64>,
    pub height: Option<i64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadImage {
    pub id: String,
    pub media_type: String,
    pub data: String,
    pub width: Option<i64>,
    pub height: Option<i64>,
}

// Spec: IMG-2, IMG-3
/// Validates and stores an image under `id` (`img_…`).
pub async fn save(
    pool: &Db,
    id: &str,
    bytes: &[u8],
    width: Option<i64>,
    height: Option<i64>,
) -> Result<SavedImage, String> {
    if !id.starts_with("img_") || id.len() <= 4 {
        return Err("invalid image id".into());
    }
    if bytes.len() > MAX_IMAGE_BYTES {
        return Err(format!("the image is larger than {} MB", MAX_IMAGE_BYTES / (1024 * 1024)));
    }
    let media_type = detect_image_type(bytes)
        .ok_or_else(|| "unsupported image format — use PNG, JPEG, GIF, WebP or AVIF".to_string())?;
    let width = width.filter(|&w| w > 0);
    let height = height.filter(|&h| h > 0);
    let created_at = crate::sync::now_iso();
    pool.with(|c| {
        diesel::replace_into(block_images::table)
            .values((
                block_images::id.eq(id),
                block_images::media_type.eq(media_type),
                block_images::data.eq(bytes),
                block_images::width.eq(width),
                block_images::height.eq(height),
                block_images::created_at.eq(&created_at),
            ))
            .execute(c)
    })?;
    Ok(SavedImage {
        id: id.to_string(),
        media_type: media_type.to_string(),
        bytes: bytes.len(),
        width,
        height,
    })
}

// Spec: IMG-2
/// Reads a stored image, or `None` when it has not reached this device yet.
pub async fn read(pool: &Db, id: &str) -> Result<Option<ReadImage>, String> {
    let row: Option<(String, Vec<u8>, Option<i64>, Option<i64>)> = pool.with(|c| {
        block_images::table
            .find(id)
            .select((
                block_images::media_type,
                block_images::data,
                block_images::width,
                block_images::height,
            ))
            .first(c)
            .optional()
    })?;
    Ok(row.map(|(media_type, data, width, height)| ReadImage {
        id: id.to_string(),
        media_type,
        data: encode(&data),
        width,
        height,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_db::{migrated_db, Scratch};

    fn fake_png(extra: usize) -> Vec<u8> {
        let mut v = vec![0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a];
        v.extend((0..extra).map(|i| (i as u8).wrapping_mul(37)));
        v
    }

    // Spec: IMG-3
    #[test]
    fn detects_supported_formats_and_rejects_svg_and_text() {
        assert_eq!(detect_image_type(&fake_png(8)), Some("image/png"));
        assert_eq!(detect_image_type(&[0xff, 0xd8, 0xff, 0xe0]), Some("image/jpeg"));
        assert_eq!(detect_image_type(b"GIF89a\x01\x00"), Some("image/gif"));
        assert_eq!(detect_image_type(b"RIFF\x24\x00\x00\x00WEBP"), Some("image/webp"));
        assert_eq!(detect_image_type(b"\x00\x00\x00\x14ftypavif\x00\x00\x00\x00"), Some("image/avif"));
        assert_eq!(
            detect_image_type(b"\x00\x00\x00\x18ftypmif1\x00\x00\x00\x00avif"),
            Some("image/avif")
        );
        assert_eq!(detect_image_type(b"<svg xmlns='http://www.w3.org/2000/svg'/>"), None);
        assert_eq!(detect_image_type(b"plain text"), None);
    }

    // Spec: IMG-2, IMG-3
    #[tokio::test]
    async fn round_trips_byte_for_byte_and_is_tracked_for_sync() {
        let scratch = Scratch::new();
        let pool = migrated_db(&scratch).await;
        let png = fake_png(64_000);
        let saved = save(&pool, "img_1", &png, Some(640), Some(480)).await.unwrap();
        assert_eq!(saved.id, "img_1");
        assert_eq!(saved.media_type, "image/png");
        assert_eq!(saved.bytes, png.len());
        assert_eq!(saved.width, Some(640));
        assert_eq!(saved.height, Some(480));

        let loaded = read(&pool, "img_1").await.unwrap().unwrap();
        assert_eq!(loaded.media_type, "image/png");
        assert_eq!(loaded.width, Some(640));
        assert_eq!(loaded.height, Some(480));
        assert_eq!(decode(&loaded.data).unwrap(), png);

        assert!(read(&pool, "img_missing").await.unwrap().is_none());

        let tracked: i64 = pool
            .scalar("SELECT count(*) FROM sync_rows WHERE tbl = 'block_images' AND pk = 'img_1'", &[])
            .unwrap();
        assert_eq!(tracked, 1);
    }

    // Spec: IMG-3
    #[tokio::test]
    async fn rejects_svg_bad_id_and_oversized() {
        let scratch = Scratch::new();
        let pool = migrated_db(&scratch).await;
        assert!(save(&pool, "img_svg", b"<svg></svg>", None, None).await.is_err());
        assert!(save(&pool, "blk_wrong", &fake_png(8), None, None).await.is_err());
        assert!(save(&pool, "img_big", &fake_png(MAX_IMAGE_BYTES), None, None).await.is_err());
        assert!(decode("not base64!").is_err());
        assert!(decode(&"A".repeat(MAX_IMAGE_BYTES / 3 * 4 + 8)).is_err());
    }
}
