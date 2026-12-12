//! The database: one SQLite file per device, opened and queried in Rust
//! through diesel.
//!
//! Queries go through diesel's query builder over the schema in
//! `crate::schema` (the frontend's through `crate::store`). What the builder
//! can't say is SQL with diesel's `sql_query`, here: sync works over tables
//! it reads from the schema at run time, so their rows come back as column →
//! [`Value`] pairs, as SQLite stores them ([`rows`], [`execute`] and the rest).
//!
//! The migrations in `migrations/` run when the database opens, each in a
//! transaction, recorded in `schema_migrations`. A database whose migrations
//! were recorded by the SQL plugin used before (`_sqlx_migrations`) carries
//! that record over, so nothing runs twice.

// Spec: keel.ENG-1

use diesel::connection::SimpleConnection as _;
use diesel::deserialize::QueryableByName;
use diesel::r2d2::{ConnectionManager, CustomizeConnection, Pool, PooledConnection};
use diesel::row::{Field as _, NamedRow};
use diesel::sql_types::{BigInt, Binary, Double, Nullable, Text};
use diesel::sqlite::{Sqlite, SqliteConnection, SqliteType};
use diesel::{Connection as _, RunQueryDsl as _};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::time::Duration;

pub type Result<T> = std::result::Result<T, String>;

/// Diesel's result as this crate's: its error as text.
pub trait TextError<T> {
    fn text(self) -> Result<T>;
}

impl<T> TextError<T> for diesel::QueryResult<T> {
    fn text(self) -> Result<T> {
        self.map_err(|e| e.to_string())
    }
}

/// A connection to the database.
pub type Conn = SqliteConnection;

fn err<E: std::fmt::Display>(e: E) -> String {
    e.to_string()
}

/// How long a statement waits for another connection's write to finish.
const BUSY_TIMEOUT: Duration = Duration::from_secs(15);
/// Connections kept open at most.
const POOL_SIZE: u32 = 10;

// ---------------------------------------------------------------------------
// Values and rows
// ---------------------------------------------------------------------------

/// One column value, as SQLite stores it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub enum Value {
    Null,
    Int(i64),
    Real(f64),
    Text(String),
    Blob(#[serde(with = "serde_bytes")] Vec<u8>),
}

/// A row: its columns in the order selected, with their values.
pub type Row = Vec<(String, Value)>;

/// A row read without knowing its columns in advance.
struct AnyRow(Row);

impl QueryableByName<Sqlite> for AnyRow {
    fn build<'a>(row: &impl NamedRow<'a, Sqlite>) -> diesel::deserialize::Result<Self> {
        let mut out = Vec::with_capacity(row.field_count());
        for i in 0..row.field_count() {
            let field = diesel::row::Row::get(row, i).ok_or("a column went missing")?;
            let name = field.field_name().unwrap_or_default().to_string();
            let value = match field.value() {
                None => Value::Null,
                Some(mut raw) => match raw.value_type() {
                    Some(SqliteType::Long) => Value::Int(raw.read_long()),
                    Some(SqliteType::Double) => Value::Real(raw.read_double()),
                    Some(SqliteType::Binary) => Value::Blob(raw.read_blob().to_vec()),
                    Some(_) => Value::Text(raw.read_text().to_string()),
                    None => Value::Null,
                },
            };
            out.push((name, value));
        }
        Ok(AnyRow(out))
    }
}

/// What can be bound to a statement's `?`.
pub trait ToValue {
    fn to_value(&self) -> Value;
}

impl ToValue for Value {
    fn to_value(&self) -> Value {
        self.clone()
    }
}
impl ToValue for str {
    fn to_value(&self) -> Value {
        Value::Text(self.to_string())
    }
}
impl ToValue for String {
    fn to_value(&self) -> Value {
        Value::Text(self.clone())
    }
}
impl ToValue for [u8] {
    fn to_value(&self) -> Value {
        Value::Blob(self.to_vec())
    }
}
impl ToValue for Vec<u8> {
    fn to_value(&self) -> Value {
        Value::Blob(self.clone())
    }
}
impl ToValue for f64 {
    fn to_value(&self) -> Value {
        Value::Real(*self)
    }
}
impl ToValue for bool {
    fn to_value(&self) -> Value {
        Value::Int(i64::from(*self))
    }
}
macro_rules! int_to_value {
    ($($t:ty),*) => {$(
        impl ToValue for $t {
            fn to_value(&self) -> Value {
                Value::Int(*self as i64)
            }
        }
    )*};
}
int_to_value!(i64, i32, u32, u64, usize);
impl<T: ToValue + ?Sized> ToValue for &T {
    fn to_value(&self) -> Value {
        (**self).to_value()
    }
}
impl<T: ToValue> ToValue for Option<T> {
    fn to_value(&self) -> Value {
        self.as_ref().map_or(Value::Null, ToValue::to_value)
    }
}

/// What a column's value can be read as.
pub trait FromValue: Sized {
    fn from_value(v: Value) -> Result<Self>;
}

impl FromValue for Value {
    fn from_value(v: Value) -> Result<Self> {
        Ok(v)
    }
}
impl FromValue for String {
    fn from_value(v: Value) -> Result<Self> {
        match v {
            Value::Text(s) => Ok(s),
            other => Err(format!("expected text, got {other:?}")),
        }
    }
}
impl FromValue for i64 {
    fn from_value(v: Value) -> Result<Self> {
        match v {
            Value::Int(i) => Ok(i),
            other => Err(format!("expected an integer, got {other:?}")),
        }
    }
}
impl FromValue for f64 {
    fn from_value(v: Value) -> Result<Self> {
        match v {
            Value::Real(f) => Ok(f),
            Value::Int(i) => Ok(i as f64),
            other => Err(format!("expected a number, got {other:?}")),
        }
    }
}
impl FromValue for bool {
    fn from_value(v: Value) -> Result<Self> {
        match v {
            Value::Int(i) => Ok(i != 0),
            other => Err(format!("expected a boolean, got {other:?}")),
        }
    }
}
impl FromValue for Vec<u8> {
    fn from_value(v: Value) -> Result<Self> {
        match v {
            Value::Blob(b) => Ok(b),
            Value::Text(s) => Ok(s.into_bytes()),
            other => Err(format!("expected bytes, got {other:?}")),
        }
    }
}
impl<T: FromValue> FromValue for Option<T> {
    fn from_value(v: Value) -> Result<Self> {
        match v {
            Value::Null => Ok(None),
            v => T::from_value(v).map(Some),
        }
    }
}

/// What a whole row can be read as: a tuple of its columns, in order.
pub trait FromRow: Sized {
    fn from_row(row: Row) -> Result<Self>;
}

macro_rules! tuple_from_row {
    ($n:literal; $($t:ident),+) => {
        impl<$($t: FromValue),+> FromRow for ($($t,)+) {
            fn from_row(row: Row) -> Result<Self> {
                if row.len() < $n {
                    return Err(format!("expected {} columns, got {}", $n, row.len()));
                }
                let mut it = row.into_iter().map(|(_, v)| v);
                Ok(($($t::from_value(it.next().unwrap_or(Value::Null))?,)+))
            }
        }
    };
}
tuple_from_row!(1; A);
tuple_from_row!(2; A, B);
tuple_from_row!(3; A, B, C);
tuple_from_row!(4; A, B, C, D);
tuple_from_row!(5; A, B, C, D, E);
tuple_from_row!(6; A, B, C, D, E, F);
tuple_from_row!(7; A, B, C, D, E, F, G);
tuple_from_row!(8; A, B, C, D, E, F, G, H);
tuple_from_row!(9; A, B, C, D, E, F, G, H, I);
tuple_from_row!(10; A, B, C, D, E, F, G, H, I, J);

// ---------------------------------------------------------------------------
// Statements
// ---------------------------------------------------------------------------

fn statement<'q>(sql: &str, params: &[&dyn ToValue]) -> diesel::query_builder::BoxedSqlQuery<'q, Sqlite, diesel::query_builder::SqlQuery> {
    let mut q = diesel::sql_query(sql.to_string()).into_boxed::<Sqlite>();
    for p in params {
        q = match p.to_value() {
            Value::Null => q.bind::<Nullable<Text>, _>(None::<String>),
            Value::Int(i) => q.bind::<BigInt, _>(i),
            Value::Real(f) => q.bind::<Double, _>(f),
            Value::Text(s) => q.bind::<Text, _>(s),
            Value::Blob(b) => q.bind::<Binary, _>(b),
        };
    }
    q
}

/// Runs a statement; how many rows it changed.
pub fn execute(c: &mut Conn, sql: &str, params: &[&dyn ToValue]) -> Result<usize> {
    statement(sql, params).execute(c).map_err(err)
}

/// Runs several statements, without parameters (a migration, a pragma).
pub fn batch(c: &mut Conn, sql: &str) -> Result<()> {
    c.batch_execute(sql).map_err(err)
}

/// Every row a query returns.
pub fn rows(c: &mut Conn, sql: &str, params: &[&dyn ToValue]) -> Result<Vec<Row>> {
    let rows: Vec<AnyRow> = statement(sql, params).load(c).map_err(err)?;
    Ok(rows.into_iter().map(|r| r.0).collect())
}

/// Every row a query returns, one at a time, so memory stays flat however many.
pub fn each(c: &mut Conn, sql: &str, params: &[&dyn ToValue], mut f: impl FnMut(Row) -> Result<()>) -> Result<()> {
    for row in statement(sql, params).load_iter::<AnyRow, diesel::connection::DefaultLoadingMode>(c).map_err(err)? {
        f(row.map_err(err)?.0)?;
    }
    Ok(())
}

/// Every row, read as `T`.
pub fn all<T: FromRow>(c: &mut Conn, sql: &str, params: &[&dyn ToValue]) -> Result<Vec<T>> {
    rows(c, sql, params)?.into_iter().map(T::from_row).collect()
}

/// The first row, read as `T`, if there is one.
pub fn optional<T: FromRow>(c: &mut Conn, sql: &str, params: &[&dyn ToValue]) -> Result<Option<T>> {
    rows(c, sql, params)?.into_iter().next().map(T::from_row).transpose()
}

/// The first row, read as `T`; an error when there's none.
pub fn one<T: FromRow>(c: &mut Conn, sql: &str, params: &[&dyn ToValue]) -> Result<T> {
    optional(c, sql, params)?.ok_or_else(|| "no rows returned".to_string())
}

/// The first column of every row.
pub fn scalars<T: FromValue>(c: &mut Conn, sql: &str, params: &[&dyn ToValue]) -> Result<Vec<T>> {
    Ok(all::<(T,)>(c, sql, params)?.into_iter().map(|(v,)| v).collect())
}

/// The first column of the first row, if there is one.
pub fn opt_scalar<T: FromValue>(c: &mut Conn, sql: &str, params: &[&dyn ToValue]) -> Result<Option<T>> {
    Ok(optional::<(T,)>(c, sql, params)?.map(|(v,)| v))
}

/// The first column of the first row; an error when there's none.
pub fn scalar<T: FromValue>(c: &mut Conn, sql: &str, params: &[&dyn ToValue]) -> Result<T> {
    Ok(one::<(T,)>(c, sql, params)?.0)
}

/// Why a transaction ended early: diesel's error or ours.
#[derive(Debug)]
enum TxError {
    Db(diesel::result::Error),
    App(String),
}

impl From<diesel::result::Error> for TxError {
    fn from(e: diesel::result::Error) -> Self {
        TxError::Db(e)
    }
}

impl From<TxError> for String {
    fn from(e: TxError) -> Self {
        match e {
            TxError::Db(e) => e.to_string(),
            TxError::App(e) => e,
        }
    }
}

/// Runs `f` in a (deferred) transaction: committed when it returns Ok, rolled back otherwise.
pub fn transaction<T>(c: &mut Conn, f: impl FnOnce(&mut Conn) -> Result<T>) -> Result<T> {
    c.transaction::<T, TxError, _>(|c| f(c).map_err(TxError::App)).map_err(String::from)
}

/// Runs `f` in a transaction that takes the write lock at once (`BEGIN IMMEDIATE`).
pub fn immediate<T>(c: &mut Conn, f: impl FnOnce(&mut Conn) -> Result<T>) -> Result<T> {
    c.immediate_transaction::<T, TxError, _>(|c| f(c).map_err(TxError::App)).map_err(String::from)
}

// ---------------------------------------------------------------------------
// Opening it
// ---------------------------------------------------------------------------

/// Settings every connection starts with: foreign keys enforced, WAL-friendly
/// durability, and a wait rather than an error while another connection writes.
fn prepare(c: &mut Conn, wait: Duration) -> Result<()> {
    batch(
        c,
        &format!(
            "PRAGMA foreign_keys = ON; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = {};",
            wait.as_millis()
        ),
    )
}

/// Switches a file-backed database to write-ahead logging (persistent on the
/// database file) if it isn't already active, so readers and writers don't
/// block each other.
fn enable_wal(c: &mut Conn) -> Result<()> {
    let mode: String = scalar(c, "PRAGMA journal_mode", &[])?;
    if !mode.eq_ignore_ascii_case("wal") && !mode.eq_ignore_ascii_case("memory") {
        batch(c, "PRAGMA journal_mode = WAL;")?;
    }
    Ok(())
}

#[derive(Debug)]
struct Prepare(Duration);

impl CustomizeConnection<Conn, diesel::r2d2::Error> for Prepare {
    fn on_acquire(&self, c: &mut Conn) -> std::result::Result<(), diesel::r2d2::Error> {
        prepare(c, self.0).map_err(|e| diesel::r2d2::Error::QueryError(diesel::result::Error::QueryBuilderError(e.into())))
    }
}

/// One step of the schema, as `migrations/` holds them.
#[derive(Debug, Clone, Copy)]
pub struct Migration {
    pub version: i64,
    pub description: &'static str,
    pub sql: &'static str,
}

/// Tables the migrations don't make: SQLite's catalogue, and the record of
/// which migrations ran (this app's, and the SQL plugin's from before).
pub mod catalog {
    diesel::table! {
        sqlite_master (name) {
            #[sql_name = "type"]
            type_ -> Text,
            name -> Text,
            tbl_name -> Text,
        }
    }

    diesel::table! {
        schema_migrations (version) {
            version -> BigInt,
            description -> Text,
            installed_on -> Text,
        }
    }

    diesel::table! {
        #[sql_name = "_sqlx_migrations"]
        sqlx_migrations (version) {
            version -> BigInt,
            description -> Text,
            installed_on -> Text,
            success -> Bool,
        }
    }

    /// Whether the database has a table of this name.
    pub fn has_table(c: &mut super::Conn, name: &str) -> diesel::QueryResult<bool> {
        use diesel::prelude::*;
        diesel::select(diesel::dsl::exists(sqlite_master::table.filter(sqlite_master::type_.eq("table")).filter(sqlite_master::name.eq(name))))
            .get_result(c)
    }
}

/// Runs the migrations not yet run, in order, each in a transaction of its own.
pub fn migrate(c: &mut Conn, migrations: &[Migration]) -> Result<()> {
    use catalog::{schema_migrations as done, sqlx_migrations as earlier};
    use diesel::prelude::*;
    // Making the record's own table is the one thing here the builder can't say.
    batch(
        c,
        "CREATE TABLE IF NOT EXISTS schema_migrations (
           version INTEGER PRIMARY KEY,
           description TEXT NOT NULL,
           installed_on TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
         )",
    )?;
    // What the SQL plugin used before recorded counts as run.
    if catalog::has_table(c, "_sqlx_migrations").text()? {
        diesel::insert_or_ignore_into(done::table)
            .values(earlier::table.filter(earlier::success.eq(true)).select((earlier::version, earlier::description, earlier::installed_on)))
            .into_columns((done::version, done::description, done::installed_on))
            .execute(c)
            .text()?;
    }
    let mut ordered = migrations.to_vec();
    ordered.sort_by_key(|m| m.version);
    for m in ordered {
        let ran: bool = diesel::select(diesel::dsl::exists(done::table.find(m.version))).get_result(c).text()?;
        if ran {
            continue;
        }
        immediate(c, |c| {
            batch(c, m.sql).map_err(|e| format!("migration {} ({}): {e}", m.version, m.description))?;
            diesel::insert_into(done::table).values((done::version.eq(m.version), done::description.eq(m.description))).execute(c).text()?;
            Ok(())
        })?;
    }
    Ok(())
}

/// The newest migration run on this database: two devices only sync on the same schema.
pub fn schema_version(c: &mut Conn) -> Result<i64> {
    use diesel::prelude::*;
    let newest: Option<i64> = catalog::schema_migrations::table.select(diesel::dsl::max(catalog::schema_migrations::version)).first(c).text()?;
    Ok(newest.unwrap_or(0))
}

/// A connection of its own, outside the pool, to `path` (created if missing).
pub fn connect(path: &Path) -> Result<Conn> {
    let url = path.to_str().ok_or_else(|| format!("{} isn't a path SQLite can open", path.display()))?;
    let mut c = Conn::establish(url).map_err(err)?;
    prepare(&mut c, BUSY_TIMEOUT)?;
    Ok(c)
}

/// The database: a pool of connections to one file.
#[derive(Clone)]
pub struct Db {
    pool: Pool<ConnectionManager<Conn>>,
    path: PathBuf,
}

impl std::fmt::Debug for Db {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Db").field("path", &self.path).finish()
    }
}

impl Db {
    /// Opens the database at `path` (created if missing) and runs what's pending of `migrations`.
    pub fn open(path: &Path, migrations: &[Migration]) -> Result<Db> {
        let db = Db::open_as_is(path)?;
        migrate(&mut *db.get()?, migrations)?;
        Ok(db)
    }

    /// Opens the database at `path` without touching its schema.
    pub fn open_as_is(path: &Path) -> Result<Db> {
        Db::open_waiting(path, BUSY_TIMEOUT)
    }

    /// Opens the database at `path` as it is, each statement waiting up to
    /// `wait` while another connection (another process's too) writes.
    pub fn open_waiting(path: &Path, wait: Duration) -> Result<Db> {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir).map_err(|e| format!("{}: {e}", dir.display()))?;
        }
        let url = path.to_str().ok_or_else(|| format!("{} isn't a path SQLite can open", path.display()))?;
        let pool = Pool::builder()
            .max_size(POOL_SIZE)
            .min_idle(Some(1))
            .connection_timeout(Duration::from_secs(30))
            .connection_customizer(Box::new(Prepare(wait)))
            .build(ConnectionManager::<Conn>::new(url))
            .map_err(err)?;
        {
            let mut c = pool.get().map_err(err)?;
            enable_wal(&mut c)?;
        }
        Ok(Db { pool, path: path.to_path_buf() })
    }

    /// Lets go of this handle; the connections close once every handle has.
    pub fn close(self) {}

    /// The file it's kept in.
    #[allow(dead_code)]
    pub fn path(&self) -> &Path {
        &self.path
    }

    /// A connection from the pool, for a few quick statements.
    pub fn get(&self) -> Result<PooledConnection<ConnectionManager<Conn>>> {
        self.pool.get().map_err(err)
    }

    /// Runs diesel's query `f` on a connection from the pool.
    pub fn with<T>(&self, f: impl FnOnce(&mut Conn) -> diesel::QueryResult<T>) -> Result<T> {
        f(&mut *self.get()?).text()
    }

    // SQL on a connection from the pool, for the tests' fixtures: see the functions of the same names.

    #[cfg(test)]
    pub fn execute(&self, sql: &str, params: &[&dyn ToValue]) -> Result<usize> {
        execute(&mut *self.get()?, sql, params)
    }
    #[cfg(test)]
    pub fn all<T: FromRow>(&self, sql: &str, params: &[&dyn ToValue]) -> Result<Vec<T>> {
        all(&mut *self.get()?, sql, params)
    }
    #[cfg(test)]
    pub fn one<T: FromRow>(&self, sql: &str, params: &[&dyn ToValue]) -> Result<T> {
        one(&mut *self.get()?, sql, params)
    }
    #[cfg(test)]
    pub fn scalars<T: FromValue>(&self, sql: &str, params: &[&dyn ToValue]) -> Result<Vec<T>> {
        scalars(&mut *self.get()?, sql, params)
    }
    #[cfg(test)]
    pub fn scalar<T: FromValue>(&self, sql: &str, params: &[&dyn ToValue]) -> Result<T> {
        scalar(&mut *self.get()?, sql, params)
    }

    /// Runs `f` with a connection, off the async runtime's threads.
    pub async fn run<T, F>(&self, f: F) -> Result<T>
    where
        F: FnOnce(&mut Conn) -> Result<T> + Send + 'static,
        T: Send + 'static,
    {
        let pool = self.pool.clone();
        tokio::task::spawn_blocking(move || {
            let mut c = pool.get().map_err(err)?;
            f(&mut c)
        })
        .await
        .map_err(err)?
    }

    /// Runs `f` with a connection of its own, closed after, off the async runtime's
    /// threads: for settings that mustn't leak into the pool (foreign keys off
    /// while sync applies).
    pub async fn run_dedicated<T, F>(&self, f: F) -> Result<T>
    where
        F: FnOnce(&mut Conn) -> Result<T> + Send + 'static,
        T: Send + 'static,
    {
        let path = self.path.clone();
        tokio::task::spawn_blocking(move || {
            let mut c = connect(&path)?;
            f(&mut c)
        })
        .await
        .map_err(err)?
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_db::Scratch;

    const STEPS: &[Migration] = &[
        Migration { version: 1, description: "one", sql: "CREATE TABLE t (id TEXT PRIMARY KEY, n INTEGER, x REAL, b BLOB)" },
        Migration { version: 2, description: "two", sql: "ALTER TABLE t ADD COLUMN note TEXT" },
    ];

    #[test]
    fn values_go_in_and_come_back_as_stored() {
        let scratch = Scratch::new();
        let db = Db::open(&scratch.0.join("a.db"), STEPS).unwrap();
        let c = &mut *db.get().unwrap();
        execute(c, "INSERT INTO t (id, n, x, b, note) VALUES (?, ?, ?, ?, ?)", &[&"a", &3i64, &1.5f64, &vec![1u8, 2], &None::<String>]).unwrap();
        let row = &rows(c, "SELECT id, n, x, b, note FROM t", &[]).unwrap()[0];
        assert_eq!(
            row,
            &vec![
                ("id".to_string(), Value::Text("a".into())),
                ("n".to_string(), Value::Int(3)),
                ("x".to_string(), Value::Real(1.5)),
                ("b".to_string(), Value::Blob(vec![1, 2])),
                ("note".to_string(), Value::Null),
            ]
        );
        let (id, n): (String, i64) = one(c, "SELECT id, n FROM t WHERE id = ?", &[&"a"]).unwrap();
        assert_eq!((id.as_str(), n), ("a", 3));
        assert_eq!(opt_scalar::<String>(c, "SELECT id FROM t WHERE id = 'zz'", &[]).unwrap(), None);
        assert_eq!(schema_version(c).unwrap(), 2);
    }

    #[test]
    fn a_failed_transaction_leaves_nothing() {
        let scratch = Scratch::new();
        let db = Db::open(&scratch.0.join("a.db"), STEPS).unwrap();
        let c = &mut *db.get().unwrap();
        let r: Result<()> = immediate(c, |c| {
            execute(c, "INSERT INTO t (id) VALUES ('a')", &[])?;
            Err("no".into())
        });
        assert_eq!(r, Err("no".to_string()));
        assert_eq!(scalar::<i64>(c, "SELECT count(*) FROM t", &[]).unwrap(), 0);
    }

    #[test]
    fn migrations_the_sql_plugin_ran_dont_run_again() {
        let scratch = Scratch::new();
        let path = scratch.0.join("a.db");
        {
            let c = &mut connect(&path).unwrap();
            batch(
                c,
                "CREATE TABLE _sqlx_migrations (version BIGINT PRIMARY KEY, description TEXT NOT NULL,
                   installed_on TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP, success BOOLEAN NOT NULL,
                   checksum BLOB NOT NULL, execution_time BIGINT NOT NULL);
                 CREATE TABLE t (id TEXT PRIMARY KEY, n INTEGER, x REAL, b BLOB);
                 INSERT INTO _sqlx_migrations VALUES (1, 'one', CURRENT_TIMESTAMP, 1, x'00', 0);",
            )
            .unwrap();
        }
        let db = Db::open(&path, STEPS).unwrap();
        let c = &mut *db.get().unwrap();
        assert_eq!(schema_version(c).unwrap(), 2);
        assert_eq!(scalars::<String>(c, "SELECT name FROM pragma_table_info('t') ORDER BY cid", &[]).unwrap(), ["id", "n", "x", "b", "note"]);
    }

    #[test]
    fn foreign_keys_and_wal_are_enforced() {
        let scratch = Scratch::new();
        let db = Db::open_as_is(&scratch.0.join("a.db")).unwrap();
        let c = &mut *db.get().unwrap();
        assert!(scalar::<bool>(c, "PRAGMA foreign_keys", &[]).unwrap());
        assert_eq!(scalar::<String>(c, "PRAGMA journal_mode", &[]).unwrap().to_ascii_lowercase(), "wal");
    }
}
