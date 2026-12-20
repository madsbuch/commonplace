//! How far the sync under way has got (SYN-29): which device, which way rows
//! are moving, how many rows and bytes so far, how many rows are left, and
//! how far along a large message is. A sync's channel and session feed a
//! [`Meter`]; whoever listens (the service, which tells the frontend) hears
//! it at most every `EVERY`, and once more when it ends. A sync that moves
//! nothing (the idle ones, every few seconds) is never shown.

use serde::Serialize;
use std::collections::BTreeMap;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

/// Which way rows are moving.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub enum Direction {
    #[default]
    Receiving,
    Sending,
}

/// Rows and bytes moved one way.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Default)]
pub struct Flow {
    pub rows: u64,
    pub bytes: u64,
}

/// A large message on its way.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct Piece {
    pub done: u64,
    pub total: u64,
}

// Spec: SYN-29
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Transfer {
    pub peer_id: String,
    pub peer_name: String,
    pub direction: Direction,
    pub received: Flow,
    pub sent: Flow,
    /// About how many rows are still to come the way they're moving.
    pub rows_left: Option<u64>,
    /// A message larger than one chunk, on its way.
    pub message: Option<Piece>,
}

/// How often a moving sync is told.
const EVERY: Duration = Duration::from_millis(250);
/// A message is worth showing the progress of from this size: one chunk.
const SHOWN_FROM: u64 = 65_000;

type Listener = Box<dyn Fn(&str, Option<&Transfer>) + Send + Sync>;

static LISTENER: OnceLock<Listener> = OnceLock::new();
/// The transfer under way, by device (the tests run several in one process).
static CURRENT: Mutex<BTreeMap<String, Transfer>> = Mutex::new(BTreeMap::new());

/// Who hears how syncs move: (this device's id, the transfer or `None` once
/// it ended). Set once, by the app's sync service.
pub fn listen(f: impl Fn(&str, Option<&Transfer>) + Send + Sync + 'static) {
    let _ = LISTENER.set(Box::new(f));
}

/// The transfer under way on `device`, if one is moving rows.
pub fn current(device: &str) -> Option<Transfer> {
    CURRENT.lock().ok()?.get(device).cloned()
}

/// Keeps one sync's progress. Cloning shares it.
#[derive(Clone)]
pub struct Meter(Arc<Inner>);

struct Inner {
    device: String,
    state: Mutex<State>,
}

struct State {
    transfer: Transfer,
    shown: bool,
    told: Option<Instant>,
}

impl Meter {
    pub fn new(device: &str, peer_id: &str, peer_name: &str) -> Meter {
        Meter(Arc::new(Inner {
            device: device.to_string(),
            state: Mutex::new(State {
                transfer: Transfer { peer_id: peer_id.into(), peer_name: peer_name.into(), ..Transfer::default() },
                shown: false,
                told: None,
            }),
        }))
    }

    /// Rows start moving `direction`.
    pub fn phase(&self, direction: Direction) {
        self.update(true, |t| {
            t.direction = direction;
            t.rows_left = None;
            t.message = None;
        });
    }

    /// Bytes of a message `direction`: `done` of its `total` so far, `n` of
    /// them just now.
    pub fn bytes(&self, direction: Direction, n: u64, done: u64, total: u64) {
        let finished = done >= total;
        self.update(finished, |t| {
            let flow = if direction == Direction::Receiving { &mut t.received } else { &mut t.sent };
            flow.bytes += n;
            t.message = (total >= SHOWN_FROM && !finished).then_some(Piece { done, total });
        });
    }

    /// `rows` more rows moved `direction`, with about `left` still to come.
    pub fn rows(&self, direction: Direction, rows: u64, left: Option<u64>) {
        self.update(true, |t| {
            let flow = if direction == Direction::Receiving { &mut t.received } else { &mut t.sent };
            flow.rows += rows;
            t.rows_left = left;
        });
    }

    fn update(&self, now: bool, f: impl FnOnce(&mut Transfer)) {
        let Ok(mut s) = self.0.state.lock() else { return };
        f(&mut s.transfer);
        let moving = s.transfer.received.rows + s.transfer.sent.rows > 0 || s.transfer.message.is_some();
        if !moving {
            return;
        }
        let due = now || !s.shown || s.told.is_none_or(|t| t.elapsed() >= EVERY);
        if !due {
            return;
        }
        s.shown = true;
        s.told = Some(Instant::now());
        let t = s.transfer.clone();
        drop(s);
        if let Ok(mut c) = CURRENT.lock() {
            c.insert(self.0.device.clone(), t.clone());
        }
        if let Some(l) = LISTENER.get() {
            l(&self.0.device, Some(&t));
        }
    }
}

impl Drop for Inner {
    fn drop(&mut self) {
        let shown = self.state.lock().map(|s| s.shown).unwrap_or(false);
        if !shown {
            return;
        }
        if let Ok(mut c) = CURRENT.lock() {
            c.remove(&self.device);
        }
        if let Some(l) = LISTENER.get() {
            l(&self.device, None);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_sync_that_moves_nothing_is_never_shown() {
        let m = Meter::new("quiet", "p", "Phone");
        m.phase(Direction::Receiving);
        m.bytes(Direction::Receiving, 120, 120, 120);
        m.rows(Direction::Receiving, 0, Some(0));
        assert_eq!(current("quiet"), None);
    }

    #[test]
    fn a_moving_sync_is_shown_until_it_ends() {
        let m = Meter::new("moving", "p", "Phone");
        m.phase(Direction::Receiving);
        m.bytes(Direction::Receiving, 65_000, 65_000, 1_000_000);
        let t = current("moving").expect("shown while a large message comes");
        assert_eq!(t.message, Some(Piece { done: 65_000, total: 1_000_000 }));
        assert_eq!(t.peer_name, "Phone");
        m.bytes(Direction::Receiving, 935_000, 1_000_000, 1_000_000);
        m.rows(Direction::Receiving, 3, Some(10));
        let t = current("moving").unwrap();
        assert_eq!((t.received, t.message, t.rows_left), (Flow { rows: 3, bytes: 1_000_000 }, None, Some(10)));
        m.phase(Direction::Sending);
        m.rows(Direction::Sending, 2, Some(0));
        let t = current("moving").unwrap();
        assert_eq!((t.direction, t.sent.rows, t.received.rows), (Direction::Sending, 2, 3));
        drop(m);
        assert_eq!(current("moving"), None);
    }
}
