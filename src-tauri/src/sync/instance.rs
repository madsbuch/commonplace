//! Noticing a database that isn't where it was written.
//!
//! Sync knows a device by its id, and trusts that device's history to only
//! move forward: what a peer has pulled from it stays pulled, its version
//! counters only grow. A copy of the database put back later — restored from
//! a backup, one of the computer's snapshots copied over, the file carried to
//! another machine — breaks that: same id, older history. Its new writes
//! would never be pulled, and what it lost would never be sent back.
//!
//! So each copy carries a random marker (`sync_state.instance`), mirrored in
//! a file beside the database. When the two disagree — or the file is
//! missing — this database was written somewhere else, and it takes a new
//! device id before anything is written: to the book it's a new device that
//! happens to hold the old one's data, and syncs from scratch. Copies the
//! app makes itself (snapshots, exports, the pre-migration backup) are
//! marked as copies, so putting one back is caught too.
//!
//! The book still recognises it by its key (see `session::check_peer`).

// Spec: tandem.SYN-16
use crate::db::{catalog, Db, TextError as _};
use crate::schema::{book_devices, sync_state};
use diesel::prelude::*;
use std::path::{Path, PathBuf};

fn sidecar(db: &Path) -> PathBuf {
    let mut p = db.as_os_str().to_owned();
    p.push(".instance");
    PathBuf::from(p)
}

/// What [`check`] found.
#[derive(Debug, PartialEq, Eq)]
pub enum Check {
    /// No sync state yet (an older schema): nothing to do.
    NotTracked,
    /// The database is where it was written.
    Same,
    /// First check of this database: marked as this copy.
    Marked,
    /// A copy from elsewhere: it now has a new device id.
    Rotated { old_id: String, new_id: String },
}

/// Compares the database's marker with the file beside it, and gives the
/// database a new device id if it was written elsewhere. Run before anything
/// is written to it.
pub async fn check(pool: &Db, db_path: &Path) -> Result<Check, String> {
    if !pool.with(|c| catalog::has_table(c, "sync_state"))? {
        return Ok(Check::NotTracked);
    }
    let (device_id, instance): (String, Option<String>) = pool.with(|c| sync_state::table.find(1).select((sync_state::device_id, sync_state::instance)).first(c))?;
    let file = std::fs::read_to_string(sidecar(db_path)).ok().map(|s| s.trim().to_string());
    match (&instance, &file) {
        (Some(i), Some(f)) if i == f => Ok(Check::Same),
        (None, _) => {
            // Never checked: a database fresh from migration 0039, which also
            // gave it a fresh device id. Mark it as this copy.
            let marker = super::new_uuid();
            pool.with(|c| diesel::update(sync_state::table.find(1)).set(sync_state::instance.eq(&marker)).execute(c))?;
            std::fs::write(sidecar(db_path), &marker).map_err(|e| e.to_string())?;
            Ok(Check::Marked)
        }
        _ => {
            let new_id = rotate(pool).await?;
            let marker: String = pool.with(|c| sync_state::table.find(1).select(sync_state::instance.assume_not_null()).first(c))?;
            std::fs::write(sidecar(db_path), marker).map_err(|e| e.to_string())?;
            Ok(Check::Rotated { old_id: device_id, new_id })
        }
    }
}

/// Gives this database a new device id (and marker), keeping its data and
/// key. The new id is added to the book's device list as an ordinary change
/// that syncs; the old entry stays — if the original is still in use
/// somewhere (a folder copied to a second computer), it must stay listed.
/// Returns the new id.
pub async fn rotate(pool: &Db) -> Result<String, String> {
    // The write lock up front: a writer slipping in between the read and the
    // update can't make the rotation fail half-way.
    crate::db::immediate(&mut *pool.get()?, |conn| {
        let (old_id, book): (String, Option<String>) = sync_state::table.find(1).select((sync_state::device_id, sync_state::book_id)).first(conn).text()?;
        let new_id = super::new_uuid();
        diesel::update(sync_state::table.find(1))
            .set((sync_state::device_id.eq(&new_id), sync_state::instance.eq(super::new_uuid())))
            .execute(conn)
            .text()?;
        if book.is_some() {
            // Recorded by the triggers under the new id.
            let listed: Option<(String, String, String)> = book_devices::table
                .find(&old_id)
                .select((book_devices::name, book_devices::public_key, book_devices::platform))
                .first(conn)
                .optional()
                .text()?;
            if let Some((name, key, platform)) = listed {
                diesel::insert_into(book_devices::table)
                    .values((
                        book_devices::id.eq(&new_id),
                        book_devices::name.eq(name),
                        book_devices::public_key.eq(key),
                        book_devices::platform.eq(platform),
                        book_devices::added_at.eq(super::now_iso()),
                    ))
                    .execute(conn)
                    .text()?;
            }
        }
        Ok(new_id)
    })
}

/// Marks a copy the app made of its database (snapshot, export, backup) as a
/// copy, so a copy put back in place is noticed by [`check`].
pub async fn mark_copy(path: &Path) -> Result<(), String> {
    let conn = &mut crate::db::connect(path)?;
    if catalog::has_table(conn, "sync_state").text()? {
        diesel::update(sync_state::table.find(1)).set(sync_state::instance.eq(format!("copy:{}", super::new_uuid()))).execute(conn).text()?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_db::{migrated_db, Scratch};

    #[tokio::test]
    async fn a_database_in_place_keeps_its_id() {
        let dir = Scratch::new();
        let pool = migrated_db(&dir).await;
        let path = dir.0.join("book.db");
        let id = crate::sync::engine::local_state(&pool).await.unwrap().device_id;
        assert_eq!(check(&pool, &path).await.unwrap(), Check::Marked);
        assert_eq!(check(&pool, &path).await.unwrap(), Check::Same);
        assert_eq!(check(&pool, &path).await.unwrap(), Check::Same);
        assert_eq!(crate::sync::engine::local_state(&pool).await.unwrap().device_id, id);
    }

    #[tokio::test]
    async fn a_copy_elsewhere_takes_a_new_id() {
        let dir = Scratch::new();
        let pool = migrated_db(&dir).await;
        let path = dir.0.join("book.db");
        check(&pool, &path).await.unwrap();
        let id = crate::sync::engine::local_state(&pool).await.unwrap().device_id;
        // Carried to another folder (no file beside it there).
        let other = Scratch::new();
        let copy = other.0.join("book.db");
        pool.execute(&format!("VACUUM INTO '{}'", copy.display()), &[]).unwrap();
        let copied = crate::db::Db::open_as_is(&copy)
            .unwrap();
        match check(&copied, &copy).await.unwrap() {
            Check::Rotated { old_id, new_id } => {
                assert_eq!(old_id, id);
                assert_ne!(new_id, id);
            }
            other => panic!("{other:?}"),
        }
        // And from then on it's itself.
        assert_eq!(check(&copied, &copy).await.unwrap(), Check::Same);
    }

    #[tokio::test]
    async fn a_snapshot_put_back_is_noticed() {
        let dir = Scratch::new();
        let pool = migrated_db(&dir).await;
        let path = dir.0.join("book.db");
        check(&pool, &path).await.unwrap();
        let snap = dir.0.join("snapshot.db");
        pool.execute(&format!("VACUUM INTO '{}'", snap.display()), &[]).unwrap();
        mark_copy(&snap).await.unwrap();
        // Put back in place: same folder, same file beside it — but marked a copy.
        let restored = crate::db::Db::open_as_is(&snap)
            .unwrap();
        assert!(matches!(check(&restored, &path).await.unwrap(), Check::Rotated { .. }));
    }
}
