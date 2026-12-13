//! What a recording is made of, without I/O (AUD-6): its script (chapters
//! of chunks, each chunk's passages written as it's needed), the pieces it's
//! spoken in (one per passage, `<recording>.<chapter>.<chunk>.<passage>`),
//! and what to make next, `audio.lead` ahead of the listener or all of it.

use serde::{Deserialize, Serialize};
use std::collections::HashMap;

// Spec: AUD-6
/// `audio.lead` in the spec: wall-clock listening time ahead of the listener (at 1×).
pub const LEAD_SECONDS: f64 = 300.0;

// Spec: AUD-6
/// Audio seconds to keep ahead of the listener at playback `speed` so they always
/// have `audio.lead` of wall-clock listening time buffered (e.g. 10 min of audio at 2×).
pub fn lead_for_speed(speed: f64) -> f64 {
    let factor = if speed.is_finite() { speed.clamp(1.0, 2.5) } else { 1.0 };
    LEAD_SECONDS * factor
}

/// The first chapter index strictly after `current.chapter` present in `slots`, if any.
pub fn next_chapter_after(slots: &[Slot], current: &PieceKey) -> Option<usize> {
    slots.iter().find_map(|s| {
        let c = match s {
            Slot::Piece { key, .. } => key.chapter,
            Slot::Unwritten { chapter, .. } => *chapter,
        };
        (c > current.chapter).then_some(c)
    })
}
/// A passage the speech model is given at once: long enough to sound whole,
/// short enough to come back quickly (as the app's `MAX_PASSAGE`).
pub const MAX_PASSAGE: usize = 900;
/// How fast a passage is read, before any is: for how long one not yet made will take.
pub const CHARS_PER_SECOND: f64 = 15.0;
/// Silence after a passage, and after a heading (a chapter's title, read as a passage of its own).
pub const BETWEEN_PARAGRAPHS: f64 = 0.45;
pub const AFTER_HEADING: f64 = 0.9;

/// A recording's script, as the app writes it (src/lib/audio.ts).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Script {
    pub chapters: Vec<Chapter>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Chapter {
    pub title: String,
    /// The item's section it is: `html:<anchor>`, `toc:<i>`, or `front`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chunks: Option<Vec<Chunk>>,
    /// A recording made before: its chapter's passages, written at once.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub paragraphs: Option<Vec<String>>,
}

/// Source text the script model is given at once, and what it wrote of it.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Chunk {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    /// What's spoken, a piece each; null until written.
    pub passages: Option<Vec<String>>,
    // Spec: AUD-16
    /// The script model that wrote them.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
}

impl Chapter {
    /// Its chunks; a chapter made before is one chunk, already written.
    pub fn chunks(&self) -> Vec<Chunk> {
        match (&self.chunks, &self.paragraphs) {
            (Some(c), _) => c.clone(),
            (None, Some(p)) => vec![Chunk { source: None, passages: Some(p.clone()), model: None }],
            (None, None) => Vec::new(),
        }
    }
}

/// Where a piece sits in its recording's script.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct PieceKey {
    pub chapter: usize,
    pub chunk: usize,
    pub passage: usize,
}

impl PieceKey {
    pub fn id(&self, recording: &str) -> String {
        format!("{recording}.{}.{}.{}", self.chapter, self.chunk, self.passage)
    }

    /// The key in a piece's id, if it's one of `recording`'s.
    pub fn parse(id: &str, recording: &str) -> Option<PieceKey> {
        let rest = id.strip_prefix(recording)?.strip_prefix('.')?;
        let mut n = rest.split('.').map(|x| x.parse::<usize>().ok());
        let key = PieceKey { chapter: n.next()??, chunk: n.next()??, passage: n.next()?? };
        n.next().is_none().then_some(key)
    }
}

/// The recording a piece's id belongs to: all before its last three parts.
pub fn recording_of(piece: &str) -> Option<&str> {
    let mut parts = piece.rsplitn(4, '.');
    let (p, k, c, rec) = (parts.next()?, parts.next()?, parts.next()?, parts.next()?);
    [p, k, c].iter().all(|x| x.parse::<usize>().is_ok()).then_some(rec)
}

/// A place in the recording: a passage to speak, or a chunk not yet written.
#[derive(Debug, Clone, PartialEq)]
pub enum Slot {
    Piece { key: PieceKey, text: String },
    Unwritten { chapter: usize, chunk: usize, chars: usize },
}

impl Slot {
    fn chars(&self) -> usize {
        match self {
            Slot::Piece { text, .. } => text.chars().count(),
            Slot::Unwritten { chars, .. } => *chars,
        }
    }

    fn is_at(&self, at: &PieceKey) -> bool {
        match self {
            Slot::Piece { key, .. } => key == at,
            Slot::Unwritten { chapter, chunk, .. } => *chapter == at.chapter && *chunk == at.chunk,
        }
    }
}

// Spec: AUD-6
/// The recording in order: every passage, and every chunk not yet written.
pub fn slots(script: &Script) -> Vec<Slot> {
    let mut out = Vec::new();
    for (c, chapter) in script.chapters.iter().enumerate() {
        for (k, chunk) in chapter.chunks().iter().enumerate() {
            match &chunk.passages {
                None => out.push(Slot::Unwritten { chapter: c, chunk: k, chars: chunk.source.as_deref().map_or(0, |s| s.chars().count()) }),
                Some(passages) => {
                    for (p, text) in passages.iter().enumerate().filter(|(_, p)| !p.trim().is_empty()) {
                        out.push(Slot::Piece { key: PieceKey { chapter: c, chunk: k, passage: p }, text: text.clone() });
                    }
                }
            }
        }
    }
    out
}

// Spec: AUD-14
/**
 * The silence after a passage: a heading's longer, a paragraph's shorter.
 * It depends on the passage alone, never on where it falls, so a passage
 * spoken for one recording is the same piece in any other.
 */
pub fn pause_after(text: &str) -> f64 {
    let t = text.trim();
    let heading = t.chars().count() <= 80 && !t.ends_with(['.', '!', '?', ':', ';', '"', '\'', ')', ']']);
    if heading {
        AFTER_HEADING
    } else {
        BETWEEN_PARAGRAPHS
    }
}

// Spec: AUD-14
/// A chunk with this source already written for another recording: its passages, to use again, and the model that wrote them.
pub fn written_elsewhere<'a>(scripts: impl IntoIterator<Item = &'a Script>, source: &str) -> Option<(Vec<String>, Option<String>)> {
    scripts.into_iter().flat_map(|s| s.chapters.iter().flat_map(Chapter::chunks)).find_map(|k| match (k.source.as_deref(), k.passages) {
        (Some(s), Some(p)) if s == source && !p.is_empty() => Some((p, k.model)),
        _ => None,
    })
}

/// What to make next.
#[derive(Debug, Clone, PartialEq)]
pub enum Next {
    /// Write this chunk's passages first.
    Write { chapter: usize, chunk: usize },
    /// Speak these passages (a few at once).
    Speak(Vec<PieceKey>),
    /// Everything wanted is made.
    Nothing,
}

/// How fast this recording is read, from what's made: characters a second.
pub fn pace(slots: &[Slot], made: &HashMap<PieceKey, f64>) -> f64 {
    let (chars, secs) = slots.iter().fold((0usize, 0.0f64), |(c, s), slot| match slot {
        Slot::Piece { key, text, .. } => made.get(key).map_or((c, s), |sec| (c + text.chars().count(), s + sec)),
        Slot::Unwritten { .. } => (c, s),
    });
    if chars > 0 && secs > 1.0 {
        chars as f64 / secs
    } else {
        CHARS_PER_SECOND
    }
}

// Spec: AUD-6, AUD-13
/**
 * What to make next: from `from` (where the listener is; the start if
 * unknown), the first thing not made within `lead` seconds (all of it when
 * `lead` is None). Passages are spoken up to `at_once` together; a chunk
 * not yet written is written first.
 */
pub fn next(slots: &[Slot], made: &HashMap<PieceKey, f64>, from: Option<&PieceKey>, lead: Option<f64>, at_once: usize) -> Next {
    let start = from.and_then(|f| slots.iter().position(|s| s.is_at(f))).unwrap_or(0);
    let pace = pace(slots, made);
    let mut ahead = 0.0;
    let mut speak = Vec::new();
    for slot in &slots[start..] {
        if lead.is_some_and(|l| ahead >= l) {
            break;
        }
        match slot {
            Slot::Unwritten { chapter, chunk, .. } => {
                if speak.is_empty() {
                    return Next::Write { chapter: *chapter, chunk: *chunk };
                }
                break;
            }
            Slot::Piece { key, .. } => match made.get(key) {
                Some(sec) => ahead += sec,
                None => {
                    speak.push(*key);
                    if speak.len() >= at_once {
                        break;
                    }
                    ahead += slot.chars() as f64 / pace;
                }
            },
        }
    }
    if speak.is_empty() {
        Next::Nothing
    } else {
        Next::Speak(speak)
    }
}

// Spec: AUD-18
/// What to make next of one chapter, all of it.
pub fn next_in_chapter(slots: &[Slot], made: &HashMap<PieceKey, f64>, chapter: usize, at_once: usize) -> Next {
    next_in_chapters(slots, made, &[chapter], at_once)
}

/// What to make next across an ordered list of chapter indices (or all chapters when empty).
pub fn next_in_chapters(slots: &[Slot], made: &HashMap<PieceKey, f64>, chapters: &[usize], at_once: usize) -> Next {
    if chapters.is_empty() {
        return next(slots, made, None, None, at_once);
    }
    let allowed: std::collections::HashSet<usize> = chapters.iter().copied().collect();
    let own: Vec<Slot> = slots
        .iter()
        .filter(|s| {
            let c = match s {
                Slot::Piece { key, .. } => key.chapter,
                Slot::Unwritten { chapter, .. } => *chapter,
            };
            allowed.contains(&c)
        })
        .cloned()
        .collect();
    next(&own, made, None, None, at_once)
}

/// Up to `max_chunks` unwritten `(chapter, chunk)` pairs ahead of `from`, restricted to
/// `chapters` when non-empty. Used to pipeline script preparation ahead of TTS synthesis.
pub fn next_unwritten_chunks(
    slots: &[Slot],
    chapters: Option<&[usize]>,
    from: Option<&PieceKey>,
    max_chunks: usize,
) -> Vec<(usize, usize)> {
    if max_chunks == 0 {
        return Vec::new();
    }
    let start = from.and_then(|f| slots.iter().position(|s| s.is_at(f))).unwrap_or(0);
    let allowed: Option<std::collections::HashSet<usize>> =
        chapters.filter(|c| !c.is_empty()).map(|c| c.iter().copied().collect());
    let mut out = Vec::with_capacity(max_chunks);
    for slot in &slots[start..] {
        if let Slot::Unwritten { chapter, chunk, .. } = slot {
            if allowed.as_ref().is_some_and(|set| !set.contains(chapter)) {
                continue;
            }
            if !out.contains(&(*chapter, *chunk)) {
                out.push((*chapter, *chunk));
                if out.len() >= max_chunks {
                    break;
                }
            }
        }
    }
    out
}

/// Progress summary for a subset of chapters (or the whole script when `chapters` is empty).
#[derive(Debug, Clone, PartialEq)]
pub struct ChapterProgress {
    pub done_chars: usize,
    pub total_chars: usize,
    pub done_seconds: f64,
    pub total_seconds: f64,
    pub unwritten_chunks: usize,
    pub done_chapters: usize,
    pub total_chapters: usize,
    pub active_chapter: Option<usize>,
}

pub fn progress_in_chapters(slots: &[Slot], made: &HashMap<PieceKey, f64>, chapters: &[usize]) -> ChapterProgress {
    let allowed: Option<std::collections::HashSet<usize>> =
        (!chapters.is_empty()).then(|| chapters.iter().copied().collect());
    let rate = pace(slots, made);
    let mut done_chars = 0usize;
    let mut total_chars = 0usize;
    let mut done_seconds = 0.0f64;
    let mut total_seconds = 0.0f64;
    let mut unwritten_chunks = 0usize;
    let mut active_chapter: Option<usize> = None;
    let mut chapter_total: HashMap<usize, usize> = HashMap::new();
    let mut chapter_done: HashMap<usize, usize> = HashMap::new();

    for slot in slots {
        let ch = match slot {
            Slot::Piece { key, .. } => key.chapter,
            Slot::Unwritten { chapter, .. } => *chapter,
        };
        if allowed.as_ref().is_some_and(|set| !set.contains(&ch)) {
            continue;
        }
        *chapter_total.entry(ch).or_insert(0) += 1;
        let chars = slot.chars();
        total_chars += chars;
        match slot {
            Slot::Unwritten { .. } => {
                unwritten_chunks += 1;
                total_seconds += chars as f64 / rate;
                if active_chapter.is_none() {
                    active_chapter = Some(ch);
                }
            }
            Slot::Piece { key, .. } => match made.get(key) {
                Some(&sec) => {
                    done_chars += chars;
                    done_seconds += sec;
                    total_seconds += sec;
                    *chapter_done.entry(ch).or_insert(0) += 1;
                }
                None => {
                    total_seconds += chars as f64 / rate;
                    if active_chapter.is_none() {
                        active_chapter = Some(ch);
                    }
                }
            },
        }
    }

    let total_chapters = chapter_total.len();
    let done_chapters = chapter_total
        .iter()
        .filter(|(&ch, &tot)| tot > 0 && chapter_done.get(&ch).copied().unwrap_or(0) == tot)
        .count();

    ChapterProgress {
        done_chars,
        total_chars,
        done_seconds,
        total_seconds,
        unwritten_chunks,
        done_chapters,
        total_chapters,
        active_chapter,
    }
}

/// Deterministic offline prose cleanup (no LLM) for clean non-math books:
/// strips standalone page numbers, soft hyphens, line-break hyphenation,
/// bare URLs, and numeric citation brackets like `[12]` or `[1, 2–4]`.
pub fn direct_prose_passages(source: &str) -> Vec<String> {
    let mut paragraphs: Vec<String> = Vec::new();
    let mut current: Vec<String> = Vec::new();

    let flush = |current: &mut Vec<String>, paragraphs: &mut Vec<String>| {
        if current.is_empty() {
            return;
        }
        let mut joined = String::new();
        for line in current.drain(..) {
            if joined.ends_with('-') {
                let starts_lower = line.chars().next().is_some_and(char::is_lowercase);
                let prev_alpha = joined
                    .chars()
                    .rev()
                    .nth(1)
                    .is_some_and(char::is_alphabetic);
                if starts_lower && prev_alpha {
                    joined.pop();
                    joined.push_str(&line);
                    continue;
                }
            }
            if !joined.is_empty() {
                joined.push(' ');
            }
            joined.push_str(&line);
        }
        let cleaned = clean_prose_inline(&joined);
        if !cleaned.is_empty() {
            paragraphs.push(cleaned);
        }
    };

    for raw_line in source.replace('\r', "").replace('\u{00AD}', "").lines() {
        let line = raw_line.trim();
        if line.is_empty() {
            flush(&mut current, &mut paragraphs);
            continue;
        }
        if is_page_number_line(line) {
            continue;
        }
        current.push(line.to_string());
    }
    flush(&mut current, &mut paragraphs);

    if paragraphs.is_empty() {
        let fallback = source.split_whitespace().collect::<Vec<_>>().join(" ");
        if !fallback.is_empty() {
            paragraphs.push(fallback);
        }
    }
    passages(&paragraphs)
}

fn is_page_number_line(line: &str) -> bool {
    let trimmed = line.trim_matches(|c: char| c.is_whitespace() || matches!(c, '-' | '–' | '—' | '|'));
    if trimmed.is_empty() {
        return true;
    }
    let lower = trimmed.to_ascii_lowercase();
    let rest = lower.strip_prefix("page ").or_else(|| lower.strip_prefix("p. ")).unwrap_or(&lower).trim();
    !rest.is_empty() && rest.len() <= 6 && rest.chars().all(|c| c.is_ascii_digit())
}

fn clean_prose_inline(s: &str) -> String {
    // 1. Strip bracketed numeric citations like [12], [1, 2], [3–7], [4-8].
    let mut no_cites = String::with_capacity(s.len());
    let chars: Vec<char> = s.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        if chars[i] == '[' {
            if let Some(rel_end) = chars[i + 1..].iter().position(|&c| c == ']') {
                let end = i + 1 + rel_end;
                let inner = &chars[i + 1..end];
                let looks_numeric_cite = !inner.is_empty()
                    && inner.iter().any(|c| c.is_ascii_digit())
                    && inner.iter().all(|c| {
                        c.is_ascii_digit() || matches!(c, ',' | ';' | ' ' | '-' | '–' | '—')
                    });
                if looks_numeric_cite {
                    i = end + 1;
                    continue;
                }
            }
        }
        no_cites.push(chars[i]);
        i += 1;
    }
    // 2. Drop bare URLs and collapse extra spaces.
    let words: Vec<&str> = no_cites
        .split_whitespace()
        .filter(|w| {
            let w_clean = w.trim_matches(|c: char| matches!(c, '(' | ')' | '<' | '>' | ',' | '.' | ';'));
            !(w_clean.starts_with("http://") || w_clean.starts_with("https://") || w_clean.starts_with("www."))
        })
        .collect();
    let joined = words.join(" ");
    joined
        .replace(" .", ".")
        .replace(" ,", ",")
        .replace(" ;", ";")
        .replace(" :", ":")
        .replace(" ?", "?")
        .replace(" !", "!")
        .trim()
        .to_string()
}

/// Whether every passage of the recording is made.
pub fn complete(slots: &[Slot], made: &HashMap<PieceKey, f64>) -> bool {
    slots.iter().all(|s| matches!(s, Slot::Piece { key, .. } if made.contains_key(key)))
}

/// How much of the recording is made, by its text: 0 to 1.
pub fn progress(slots: &[Slot], made: &HashMap<PieceKey, f64>) -> f64 {
    let total: usize = slots.iter().map(Slot::chars).sum();
    let done: usize = slots.iter().filter(|s| matches!(s, Slot::Piece { key, .. } if made.contains_key(key))).map(Slot::chars).sum();
    if total == 0 {
        1.0
    } else {
        done as f64 / total as f64
    }
}

/// The made pieces that follow `after` without a gap: what a player's queue can take on.
pub fn run_after(slots: &[Slot], made: &HashMap<PieceKey, f64>, after: &PieceKey) -> Vec<PieceKey> {
    let Some(at) = slots.iter().position(|s| s.is_at(after)) else { return Vec::new() };
    slots[at + 1..]
        .iter()
        .map_while(|s| match s {
            Slot::Piece { key, .. } if made.contains_key(key) => Some(*key),
            _ => None,
        })
        .collect()
}

/// The made pieces without a gap around `at`, and where `at` is among them: a player's queue.
pub fn run_around(slots: &[Slot], made: &HashMap<PieceKey, f64>, at: &PieceKey) -> (Vec<PieceKey>, usize) {
    let Some(i) = slots.iter().position(|s| s.is_at(at)) else { return (Vec::new(), 0) };
    let is_made = |s: &Slot| matches!(s, Slot::Piece { key, .. } if made.contains_key(key));
    if !is_made(&slots[i]) {
        return (Vec::new(), 0);
    }
    let mut first = i;
    while first > 0 && is_made(&slots[first - 1]) {
        first -= 1;
    }
    let mut keys: Vec<PieceKey> = slots[first..=i]
        .iter()
        .filter_map(|s| match s {
            Slot::Piece { key, .. } => Some(*key),
            Slot::Unwritten { .. } => None,
        })
        .collect();
    keys.extend(run_after(slots, made, at));
    (keys, i - first)
}

// Spec: AUD-6
/// Text cut where it reads naturally: at paragraphs, then sentences, then words (as the app's `cut`).
pub fn cut(text: &str, max: usize) -> Vec<String> {
    let mut out = Vec::new();
    let mut current = String::new();
    let len = |s: &str| s.chars().count();
    let push = |current: &mut String, out: &mut Vec<String>| {
        if !current.trim().is_empty() {
            out.push(current.trim().to_string());
        }
        current.clear();
    };
    for para in text.split("\n\n") {
        let p = para.split_whitespace().collect::<Vec<_>>().join(" ");
        if p.is_empty() {
            continue;
        }
        if len(&p) <= max {
            if !current.is_empty() && len(&current) + len(&p) + 2 > max {
                push(&mut current, &mut out);
            }
            if current.is_empty() {
                current = p;
            } else {
                current = format!("{current}\n\n{p}");
            }
            continue;
        }
        push(&mut current, &mut out);
        for s in sentences(&p) {
            if len(&s) > max {
                push(&mut current, &mut out);
                for w in s.split(' ') {
                    if len(&current) + len(w) + 1 > max {
                        push(&mut current, &mut out);
                    }
                    if current.is_empty() {
                        current = w.to_string();
                    } else {
                        current = format!("{current} {w}");
                    }
                }
                continue;
            }
            if len(&current) + len(&s) > max {
                push(&mut current, &mut out);
            }
            current.push_str(&s);
        }
        push(&mut current, &mut out);
    }
    push(&mut current, &mut out);
    out
}

/// A paragraph's sentences, each with the space after it.
fn sentences(p: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut current = String::new();
    let mut chars = p.chars().peekable();
    while let Some(ch) = chars.next() {
        current.push(ch);
        if matches!(ch, '.' | '!' | '?') {
            while let Some(&n) = chars.peek() {
                if matches!(n, '.' | '!' | '?' | '"' | '\'' | ')' | ']') {
                    current.push(n);
                    chars.next();
                } else {
                    break;
                }
            }
            while let Some(&n) = chars.peek() {
                if n.is_whitespace() {
                    current.push(n);
                    chars.next();
                } else {
                    break;
                }
            }
            out.push(std::mem::take(&mut current));
        }
    }
    if !current.is_empty() {
        out.push(current);
    }
    out
}

// Spec: AUD-6
/// What the speech model is given: one paragraph at a time, long ones cut at sentences.
pub fn passages(paragraphs: &[String]) -> Vec<String> {
    paragraphs.iter().flat_map(|p| cut(p, MAX_PASSAGE).into_iter().flat_map(|c| c.split("\n\n").map(str::to_string).collect::<Vec<_>>())).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn script(json: &str) -> Script {
        serde_json::from_str(json).unwrap()
    }

    fn pk(c: usize, k: usize, p: usize) -> PieceKey {
        PieceKey { chapter: c, chunk: k, passage: p }
    }

    const TWO_CHAPTERS: &str = r#"{"chapters":[
        {"title":"One","chunks":[{"source":"a","passages":["First.","Second."]},{"source":"b","passages":null}]},
        {"title":"Two","chunks":[{"source":"c","passages":["Third."]}]}]}"#;

    #[test]
    fn a_piece_is_named_by_its_recording_and_place() {
        let k = pk(2, 0, 7);
        assert_eq!(k.id("recordings_01abc"), "recordings_01abc.2.0.7");
        assert_eq!(PieceKey::parse("recordings_01abc.2.0.7", "recordings_01abc"), Some(k));
        assert_eq!(PieceKey::parse("recordings_01abc.2.0", "recordings_01abc"), None);
        assert_eq!(PieceKey::parse("recordings_02xyz.2.0.7", "recordings_01abc"), None);
        assert_eq!(recording_of("recordings_01abc.2.0.7"), Some("recordings_01abc"));
        assert_eq!(recording_of("recordings_01abc"), None);
    }

    #[test]
    fn scripts_made_before_read_as_one_written_chunk_a_chapter() {
        let s = script(r#"{"chapters":[{"title":"1 Introduction","paragraphs":["One.","Two."]}]}"#);
        let slots = slots(&s);
        assert_eq!(slots.len(), 2);
        assert!(matches!(&slots[0], Slot::Piece { key, .. } if *key == pk(0, 0, 0)));
    }

    #[test]
    fn the_recording_is_its_passages_in_order_and_its_chunks_not_yet_written() {
        let s = script(TWO_CHAPTERS);
        let slots = slots(&s);
        assert_eq!(slots.len(), 4);
        assert!(matches!(&slots[0], Slot::Piece { key, .. } if *key == pk(0, 0, 0)));
        assert!(matches!(&slots[2], Slot::Unwritten { chapter: 0, chunk: 1, chars: 1 }));
        assert!(matches!(&slots[3], Slot::Piece { key, .. } if *key == pk(1, 0, 0)));
    }

    #[test]
    fn a_passage_pauses_by_what_it_is_not_where_it_falls() {
        assert_eq!(pause_after("2.1 Attention"), AFTER_HEADING);
        assert_eq!(pause_after("Background"), AFTER_HEADING);
        assert_eq!(pause_after("Attention weighs every word against every other."), BETWEEN_PARAGRAPHS);
        assert_eq!(pause_after("As follows:"), BETWEEN_PARAGRAPHS);
        assert_eq!(pause_after(&"word ".repeat(30)), BETWEEN_PARAGRAPHS);
    }

    #[test]
    fn a_chunk_written_for_another_recording_is_found_by_its_source() {
        let section = script(r#"{"chapters":[{"title":"2 Background","key":"html:S2","chunks":[{"source":"2 Background\n\nOnce.","passages":["2 Background","Once."],"model":"m"}]}]}"#);
        let whole = script(r#"{"chapters":[{"title":"1 Intro","chunks":[{"source":"1 Intro\n\nHi.","passages":null}]},{"title":"2 Background","chunks":[{"source":"2 Background\n\nOnce.","passages":null}]}]}"#);
        assert_eq!(written_elsewhere([&section, &whole], "2 Background\n\nOnce."), Some((vec!["2 Background".to_string(), "Once.".to_string()], Some("m".to_string()))));
        assert_eq!(written_elsewhere([&section, &whole], "1 Intro\n\nHi."), None);
        assert_eq!(written_elsewhere([&whole], "2 Background\n\nOnce."), None);
    }

    #[test]
    fn what_comes_next_is_the_first_thing_not_made_within_the_lead() {
        let slots = slots(&script(TWO_CHAPTERS));
        let mut made = HashMap::new();
        assert_eq!(next(&slots, &made, None, Some(LEAD_SECONDS), 3), Next::Speak(vec![pk(0, 0, 0), pk(0, 0, 1)]));
        made.insert(pk(0, 0, 0), 10.0);
        made.insert(pk(0, 0, 1), 10.0);
        assert_eq!(next(&slots, &made, None, Some(LEAD_SECONDS), 3), Next::Write { chapter: 0, chunk: 1 });
        // Within a short lead, what's made is enough.
        assert_eq!(next(&slots, &made, None, Some(15.0), 3), Next::Nothing);
        // From further on, further on is made.
        assert_eq!(next(&slots, &made, Some(&pk(1, 0, 0)), Some(LEAD_SECONDS), 3), Next::Speak(vec![pk(1, 0, 0)]));
        // Skipping to a chunk not yet written writes it.
        assert_eq!(next(&slots, &made, Some(&pk(0, 1, 0)), Some(5.0), 3), Next::Write { chapter: 0, chunk: 1 });
        // All of it: everything, from the start.
        made.insert(pk(1, 0, 0), 3.0);
        assert_eq!(next(&slots, &made, Some(&pk(1, 0, 0)), None, 3), Next::Nothing);
        assert_eq!(next(&slots, &made, None, None, 3), Next::Write { chapter: 0, chunk: 1 });
        assert!(!complete(&slots, &made));
        // "First." "Second." and "Third." made, of those and one character not yet written.
        assert!((progress(&slots, &made) - 19.0 / 20.0).abs() < 1e-9);
    }

    // Spec: AUD-18
    #[test]
    fn a_chapter_is_made_on_its_own() {
        let slots = slots(&script(TWO_CHAPTERS));
        let mut made = HashMap::new();
        assert_eq!(next_in_chapter(&slots, &made, 1, 3), Next::Speak(vec![pk(1, 0, 0)]));
        assert_eq!(next_in_chapter(&slots, &made, 0, 3), Next::Speak(vec![pk(0, 0, 0), pk(0, 0, 1)]));
        made.insert(pk(0, 0, 0), 1.0);
        made.insert(pk(0, 0, 1), 1.0);
        assert_eq!(next_in_chapter(&slots, &made, 0, 3), Next::Write { chapter: 0, chunk: 1 });
        made.insert(pk(1, 0, 0), 1.0);
        assert_eq!(next_in_chapter(&slots, &made, 1, 3), Next::Nothing);
        assert_eq!(next_in_chapter(&slots, &made, 7, 3), Next::Nothing);
    }

    #[test]
    fn at_most_so_many_passages_are_spoken_at_once() {
        let s = script(r#"{"chapters":[{"title":"A","chunks":[{"passages":["1.","2.","3.","4.","5."]}]}]}"#);
        let slots = slots(&s);
        assert_eq!(next(&slots, &HashMap::new(), None, None, 3), Next::Speak(vec![pk(0, 0, 0), pk(0, 0, 1), pk(0, 0, 2)]));
    }

    #[test]
    fn the_lead_is_counted_in_seconds_of_listening() {
        // Ten passages of 150 characters: ten seconds each before any is made.
        let p: Vec<String> = (0..10).map(|i| format!("{i}{}", "x".repeat(149))).collect();
        let s = Script { chapters: vec![Chapter { title: "A".into(), key: None, chunks: Some(vec![Chunk { source: None, passages: Some(p), model: None }]), paragraphs: None }] };
        let slots = slots(&s);
        let mut made = HashMap::new();
        for i in 0..3 {
            made.insert(pk(0, 0, i), 10.0);
        }
        // 30 s made; a lead of 45 s wants two more.
        assert_eq!(next(&slots, &made, None, Some(45.0), 5), Next::Speak(vec![pk(0, 0, 3), pk(0, 0, 4)]));
        assert_eq!(next(&slots, &made, None, Some(25.0), 5), Next::Nothing);
    }

    #[test]
    fn a_queue_is_the_run_of_made_pieces_around_where_it_plays() {
        let slots = slots(&script(TWO_CHAPTERS));
        let mut made = HashMap::new();
        made.insert(pk(0, 0, 0), 1.0);
        made.insert(pk(0, 0, 1), 1.0);
        made.insert(pk(1, 0, 0), 1.0);
        assert_eq!(run_around(&slots, &made, &pk(0, 0, 1)), (vec![pk(0, 0, 0), pk(0, 0, 1)], 1));
        // Not across a chunk not yet written.
        assert_eq!(run_after(&slots, &made, &pk(0, 0, 1)), vec![]);
        assert_eq!(run_after(&slots, &made, &pk(0, 0, 0)), vec![pk(0, 0, 1)]);
        assert_eq!(run_around(&slots, &made, &pk(1, 0, 0)), (vec![pk(1, 0, 0)], 0));
        assert_eq!(run_around(&slots, &HashMap::new(), &pk(0, 0, 0)), (vec![], 0));
    }

    #[test]
    fn pace_comes_from_what_is_made() {
        let slots = slots(&script(r#"{"chapters":[{"title":"A","chunks":[{"passages":["0123456789"]}]}]}"#));
        assert_eq!(pace(&slots, &HashMap::new()), CHARS_PER_SECOND);
        let mut made = HashMap::new();
        made.insert(pk(0, 0, 0), 2.0);
        assert_eq!(pace(&slots, &made), 5.0);
    }

    #[test]
    fn text_is_cut_at_paragraphs_then_sentences_then_words() {
        assert_eq!(cut("One.\n\nTwo.", 100), vec!["One.\n\nTwo."]);
        assert_eq!(cut("One.\n\nTwo.", 6), vec!["One.", "Two."]);
        assert_eq!(cut("First sentence. Second one here.", 20), vec!["First sentence.", "Second one here."]);
        let long = "word ".repeat(30);
        assert!(cut(&long, 20).iter().all(|c| c.chars().count() <= 20));
        let p = passages(&["A short one.".to_string(), format!("{} And more.", "Long sentence here. ".repeat(60))]);
        assert_eq!(p[0], "A short one.");
        assert!(p.len() > 2 && p.iter().all(|x| x.chars().count() <= MAX_PASSAGE));
    }

    #[test]
    fn a_script_written_back_keeps_what_the_app_wrote() {
        let s = script(TWO_CHAPTERS);
        let back: Script = serde_json::from_str(&serde_json::to_string(&s).unwrap()).unwrap();
        assert_eq!(back, s);
        assert!(serde_json::to_string(&s).unwrap().contains(r#""passages":null"#));
    }

    // Spec: AUD-6
    #[test]
    fn lead_scales_with_playback_speed_and_finds_next_chapter() {
        assert_eq!(lead_for_speed(0.8), LEAD_SECONDS);
        assert_eq!(lead_for_speed(1.0), LEAD_SECONDS);
        assert_eq!(lead_for_speed(1.5), LEAD_SECONDS * 1.5);
        assert_eq!(lead_for_speed(2.0), LEAD_SECONDS * 2.0);
        assert_eq!(lead_for_speed(f64::NAN), LEAD_SECONDS);

        let slots = slots(&script(TWO_CHAPTERS));
        assert_eq!(next_chapter_after(&slots, &pk(0, 0, 0)), Some(1));
        assert_eq!(next_chapter_after(&slots, &pk(1, 0, 0)), None);
    }

    #[test]
    fn studio_helpers_track_chapters_prefetch_and_direct_prose() {
        let s = script(TWO_CHAPTERS);
        let slots = slots(&s);
        assert_eq!(next_unwritten_chunks(&slots, None, None, 3), vec![(0, 1)]);
        assert_eq!(next_unwritten_chunks(&slots, Some(&[1]), None, 3), vec![]);
        let mut made = HashMap::new();
        made.insert(pk(1, 0, 0), 4.0);
        let prog = progress_in_chapters(&slots, &made, &[0, 1]);
        assert_eq!(prog.total_chapters, 2);
        assert_eq!(prog.done_chapters, 1);
        assert_eq!(prog.unwritten_chunks, 1);
        assert_eq!(prog.active_chapter, Some(0));

        let cleaned = direct_prose_passages("12\n\nThis is a hyphen-\nated word [1, 2–4] see https://example.com/a .\n\n— 13 —\n\nSecond paragraph.");
        assert_eq!(cleaned, vec!["This is a hyphenated word see.", "Second paragraph."]);
    }
}
