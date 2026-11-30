//! Databases for tests: a scratch folder per test, and a file-backed database
//! with every app migration applied, as the app applies them.

use crate::db::Db;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU32, Ordering};

/// A fresh scratch directory per test, removed on drop.
pub(crate) struct Scratch(pub(crate) PathBuf);

impl Scratch {
    pub(crate) fn new() -> Self {
        static N: AtomicU32 = AtomicU32::new(0);
        let dir = std::env::temp_dir().join(format!(
            "commonplace-test-{}-{}",
            std::process::id(),
            N.fetch_add(1, Ordering::SeqCst)
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        Scratch(dir)
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// A file-backed database (`book.db` in `scratch`) with every app migration applied.
pub(crate) async fn migrated_db(scratch: &Scratch) -> Db {
    let path = scratch.0.join("book.db");
    tokio::task::spawn_blocking(move || Db::open(&path, &crate::migrations())).await.unwrap().unwrap()
}
