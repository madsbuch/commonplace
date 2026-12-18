//! A library item's PDF (`library_files` in `src/db/schema.ts`), and the
//! EPUB it came from (`library_epubs`), byte for byte; and an EPUB's
//! contents, unpacked for the frontend to make its HTML version from. Through Rust, as in Tally, because the SQL plugin's JS API can only
//! pass JSON values. The bytes cross the IPC as base64 both ways: raw IPC
//! bodies work on the desktop but don't reach Rust on Android.

use base64::Engine as _;
use crate::db::Db;
use crate::schema::{library_epubs, library_files};
use diesel::prelude::*;
use serde::Serialize;
use std::io::Read as _;

/// Bytes from the base64 the frontend sends (standard alphabet, padded).
pub fn decode(data: &str) -> Result<Vec<u8>, String> {
    // At most the largest file's worth: base64 is 4 characters per 3 bytes.
    if data.len() > MAX_FILE_BYTES / 3 * 4 + 4 {
        return Err(format!("the file is larger than {} MB", MAX_FILE_BYTES / (1024 * 1024)));
    }
    base64::engine::general_purpose::STANDARD
        .decode(data.trim())
        .map_err(|e| format!("the file didn't arrive intact: {e}"))
}

/// Bytes as base64 for the frontend.
pub fn encode(bytes: &[u8]) -> String {
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

// Spec: LIB-2
/// `library.max-file-size` in the spec.
pub const MAX_FILE_BYTES: usize = 100 * 1024 * 1024;

/// Whether `bytes` look like a PDF: the `%PDF-` header within the first
/// kilobyte (some writers put junk before it, and readers allow that).
pub fn looks_like_pdf(bytes: &[u8]) -> bool {
    bytes[..bytes.len().min(1024)].windows(5).any(|w| w == b"%PDF-")
}

// Spec: LIB-7
/// Stores (or replaces) the PDF of item `item_id`.
pub async fn save(pool: &Db, item_id: &str, media_type: &str, bytes: &[u8]) -> Result<(), String> {
    if bytes.len() > MAX_FILE_BYTES {
        return Err(format!("the file is larger than {} MB", MAX_FILE_BYTES / (1024 * 1024)));
    }
    if !looks_like_pdf(bytes) {
        return Err("the file isn't a PDF".into());
    }
    pool.with(|c| {
        diesel::replace_into(library_files::table)
            .values((library_files::item_id.eq(item_id), library_files::media_type.eq(media_type), library_files::data.eq(bytes)))
            .execute(c)
    })?;
    Ok(())
}

// Spec: LIB-6
/// The stored PDF of item `item_id`; an error when this device doesn't have it.
pub async fn read(pool: &Db, item_id: &str) -> Result<Vec<u8>, String> {
    let data: Option<Vec<u8>> = pool.with(|c| library_files::table.find(item_id).select(library_files::data).first(c).optional())?;
    data.ok_or_else(|| format!("item {item_id} has no PDF on this device"))
}

/// The file every EPUB holds, naming its package document.
const CONTAINER: &str = "META-INF/container.xml";

/// The most an EPUB may unpack to (what's handed over of it): a zip of a
/// 100 MB book that would inflate past this is refused, not read.
const MAX_UNPACKED_BYTES: u64 = 3 * MAX_FILE_BYTES as u64;

/// One file inside an EPUB, as the frontend reads it: markup as text,
/// pictures as base64. Fonts, style sheets, scripts and media aren't handed
/// over: the HTML version keeps none of them.
#[derive(Debug, Serialize, PartialEq)]
pub struct EpubEntry {
    pub path: String,
    pub text: Option<String>,
    pub data: Option<String>,
}

enum Part {
    Text,
    Picture,
}

fn part_of(path: &str) -> Option<Part> {
    let ext = path.rsplit_once('.').map(|(_, e)| e.to_ascii_lowercase())?;
    match ext.as_str() {
        "xhtml" | "html" | "htm" | "xml" | "opf" | "ncx" | "svg" | "lcpl" => Some(Part::Text),
        "png" | "jpg" | "jpeg" | "gif" | "webp" | "avif" | "bmp" => Some(Part::Picture),
        _ => None,
    }
}

// Spec: LIB-2, LIB-37
/// Whether `bytes` are an EPUB: a zip holding `META-INF/container.xml`.
pub fn looks_like_epub(bytes: &[u8]) -> bool {
    bytes.starts_with(b"PK\x03\x04")
        && zip::ZipArchive::new(std::io::Cursor::new(bytes)).is_ok_and(|mut z| z.by_name(CONTAINER).is_ok())
}

// Spec: LIB-37, LIB-40
/// What's inside an EPUB for its HTML version: its package, contents and
/// chapters (and its `META-INF` files, which say whether it's locked) as
/// text, its pictures as base64. Paths are as the zip names them.
pub fn unpack_epub(bytes: &[u8]) -> Result<Vec<EpubEntry>, String> {
    let mut zip = zip::ZipArchive::new(std::io::Cursor::new(bytes)).map_err(|e| format!("the file isn't an EPUB: {e}"))?;
    if zip.by_name(CONTAINER).is_err() {
        return Err("the file isn't an EPUB: it has no META-INF/container.xml".into());
    }
    let mut out = Vec::new();
    let mut left = MAX_UNPACKED_BYTES;
    for i in 0..zip.len() {
        let mut file = zip.by_index(i).map_err(|e| format!("the EPUB is damaged: {e}"))?;
        if file.is_dir() {
            continue;
        }
        let path = file.name().to_string();
        let Some(part) = part_of(&path) else { continue };
        let mut bytes = Vec::new();
        // One byte past what's left says it's too much without reading it all.
        (&mut file).take(left + 1).read_to_end(&mut bytes).map_err(|e| format!("the EPUB is damaged ({path}): {e}"))?;
        if bytes.len() as u64 > left {
            return Err(format!("the EPUB unpacks to more than {} MB", MAX_UNPACKED_BYTES / (1024 * 1024)));
        }
        left -= bytes.len() as u64;
        out.push(match part {
            Part::Text => EpubEntry { path, text: Some(String::from_utf8_lossy(&bytes).into_owned()), data: None },
            Part::Picture => EpubEntry { path, text: None, data: Some(encode(&bytes)) },
        });
    }
    Ok(out)
}

// Spec: LIB-38
/// Stores (or replaces) the EPUB item `item_id` was added from.
pub async fn save_epub(pool: &Db, item_id: &str, bytes: &[u8]) -> Result<(), String> {
    if bytes.len() > MAX_FILE_BYTES {
        return Err(format!("the file is larger than {} MB", MAX_FILE_BYTES / (1024 * 1024)));
    }
    if !looks_like_epub(bytes) {
        return Err("the file isn't an EPUB".into());
    }
    pool.with(|c| {
        diesel::replace_into(library_epubs::table)
            .values((library_epubs::item_id.eq(item_id), library_epubs::data.eq(bytes)))
            .execute(c)
    })?;
    Ok(())
}

// Spec: LIB-38
/// The EPUB item `item_id` was added from, if this device has it.
pub async fn read_epub(pool: &Db, item_id: &str) -> Result<Option<Vec<u8>>, String> {
    pool.with(|c| library_epubs::table.find(item_id).select(library_epubs::data).first(c).optional())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_db::{migrated_db, Scratch};

    fn fake_pdf(len: usize) -> Vec<u8> {
        let mut v = b"%PDF-1.7\n".to_vec();
        // Includes NULs and 0xFF, which a text round trip would mangle.
        v.extend((0..len).map(|i| (i as u8).wrapping_mul(31)));
        v
    }

    // Spec: LIB-7
    #[tokio::test]
    async fn round_trips_byte_for_byte_and_is_tracked_for_sync() {
        let scratch = Scratch::new();
        let pool = migrated_db(&scratch).await;
        let pdf = fake_pdf(3_000_000);
        save(&pool, "lib_1", "application/pdf", &pdf).await.unwrap();
        assert_eq!(read(&pool, "lib_1").await.unwrap(), pdf);
        let tracked: i64 = pool.scalar("SELECT count(*) FROM sync_rows WHERE tbl = 'library_files' AND pk = 'lib_1'", &[])
            .unwrap();
        assert_eq!(tracked, 1);
    }

    // Spec: LIB-7
    #[test]
    fn base64_round_trips() {
        let pdf = fake_pdf(100_000);
        assert_eq!(decode(&encode(&pdf)).unwrap(), pdf);
        assert!(decode("not base64!").is_err());
        assert!(decode(&"A".repeat(MAX_FILE_BYTES / 3 * 4 + 8)).is_err());
    }

    /// A small EPUB: its container, package, a chapter, a picture, a font and a style sheet.
    fn fake_epub() -> Vec<u8> {
        use std::io::Write as _;
        let mut zip = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
        let stored = zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
        let deflated = zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);
        zip.start_file("mimetype", stored).unwrap();
        zip.write_all(b"application/epub+zip").unwrap();
        zip.add_directory("META-INF/", deflated).unwrap();
        zip.start_file(CONTAINER, deflated).unwrap();
        zip.write_all(br#"<container><rootfiles><rootfile full-path="OEBPS/content.opf"/></rootfiles></container>"#).unwrap();
        zip.start_file("OEBPS/content.opf", deflated).unwrap();
        zip.write_all(b"<package/>").unwrap();
        zip.start_file("OEBPS/ch1.xhtml", deflated).unwrap();
        zip.write_all("<html><body><p>Æble</p></body></html>".as_bytes()).unwrap();
        zip.start_file("OEBPS/cover.PNG", deflated).unwrap();
        zip.write_all(&[0x89, b'P', b'N', b'G', 0, 255]).unwrap();
        zip.start_file("OEBPS/font.otf", deflated).unwrap();
        zip.write_all(b"font").unwrap();
        zip.start_file("OEBPS/style.css", deflated).unwrap();
        zip.write_all(b"p {}").unwrap();
        zip.finish().unwrap().into_inner()
    }

    // Spec: LIB-37
    #[test]
    fn unpacks_markup_as_text_and_pictures_as_base64() {
        let entries = unpack_epub(&fake_epub()).unwrap();
        let paths: Vec<&str> = entries.iter().map(|e| e.path.as_str()).collect();
        assert_eq!(paths, [CONTAINER, "OEBPS/content.opf", "OEBPS/ch1.xhtml", "OEBPS/cover.PNG"]);
        assert_eq!(entries[2].text.as_deref(), Some("<html><body><p>Æble</p></body></html>"));
        assert_eq!(entries[3].data.as_deref(), Some(encode(&[0x89, b'P', b'N', b'G', 0, 255]).as_str()));
        assert!(unpack_epub(b"%PDF-1.7").is_err());
        assert!(unpack_epub(&fake_pdf(10)).is_err());
    }

    // Spec: LIB-38
    #[tokio::test]
    async fn keeps_the_epub_byte_for_byte_and_syncs_it() {
        let scratch = Scratch::new();
        let pool = migrated_db(&scratch).await;
        let epub = fake_epub();
        assert!(looks_like_epub(&epub));
        save_epub(&pool, "lib_1", &epub).await.unwrap();
        assert_eq!(read_epub(&pool, "lib_1").await.unwrap(), Some(epub));
        assert_eq!(read_epub(&pool, "lib_2").await.unwrap(), None);
        assert!(save_epub(&pool, "lib_3", &fake_pdf(10)).await.is_err());
        let tracked: i64 = pool.scalar("SELECT count(*) FROM sync_rows WHERE tbl = 'library_epubs' AND pk = 'lib_1'", &[])
            .unwrap();
        assert_eq!(tracked, 1);
    }

    // Spec: LIB-2
    #[tokio::test]
    async fn refuses_what_isnt_a_pdf_or_is_too_large() {
        let scratch = Scratch::new();
        let pool = migrated_db(&scratch).await;
        assert!(save(&pool, "lib_1", "application/pdf", b"hello").await.is_err());
        assert!(save(&pool, "lib_2", "application/pdf", &fake_pdf(MAX_FILE_BYTES)).await.is_err());
        assert!(read(&pool, "lib_1").await.is_err());
        let mut junk_first = b"\x00\x00junk".to_vec();
        junk_first.extend(fake_pdf(10));
        assert!(looks_like_pdf(&junk_first));
    }
}
