//! A voice note's sound, without I/O: what the microphone heard on its way
//! in (bytes to samples), and a stored recording on its way to the speech
//! model, which wants mono at 16 kHz in stretches it can hold in memory.

use crate::audio::webm::read::{children, element};
use opus_pure::OpusDecoder;

type Result<T> = std::result::Result<T, String>;

/// The rate the speech model listens at.
pub const MODEL_RATE: usize = 16_000;
/// A stretch handed to the model at once: a long recording is transcribed a
/// stretch at a time, so an hour of sound is never held as samples.
pub const STRETCH_SECONDS: usize = 5 * 60;
/// A stretch ends at the quietest moment of its last this many seconds.
const CUT_WITHIN_SECONDS: usize = 20;
/// The moment is this long.
const QUIET_SECONDS: f64 = 0.4;

const SEGMENT: u32 = 0x1853_8067;
const TRACKS: u32 = 0x1654_AE6B;
const TRACK_ENTRY: u32 = 0xAE;
const CODEC_PRIVATE: u32 = 0x63A2;
const CLUSTER: u32 = 0x1F43_B675;
const SIMPLE_BLOCK: u32 = 0xA3;
/// A SimpleBlock's own header: the track, the time, the flags.
const BLOCK_HEADER: usize = 4;

/// Samples from the bytes the web view sends: 16-bit, little-endian, mono.
pub fn samples(bytes: &[u8]) -> Vec<i16> {
    bytes.chunks_exact(2).map(|b| i16::from_le_bytes([b[0], b[1]])).collect()
}

/// A recording as stored (our WebM of one Opus track): its packets in order,
/// and the encoder's delay in 48 kHz samples.
pub fn packets(webm: &[u8]) -> Result<(Vec<&[u8]>, usize)> {
    let broken = || "the recording can't be read".to_string();
    let (_, data, len) = element(webm, 0).ok_or_else(broken)?;
    let (id, seg, seg_len) = element(webm, data + len).ok_or_else(broken)?;
    if id != SEGMENT {
        return Err(broken());
    }
    let end = (seg + seg_len).min(webm.len());
    let mut out = Vec::new();
    let mut pre_skip = 0usize;
    for (id, d, l) in children(webm, seg, end) {
        let to = (d + l).min(webm.len());
        if id == TRACKS {
            for (tid, td, tl) in children(webm, d, to) {
                if tid != TRACK_ENTRY {
                    continue;
                }
                for (cid, cd, cl) in children(webm, td, (td + tl).min(webm.len())) {
                    // OpusHead: the delay is 16 bits, little-endian, at byte 10.
                    if cid == CODEC_PRIVATE && cl >= 12 && cd + 12 <= webm.len() {
                        pre_skip = usize::from(u16::from_le_bytes([webm[cd + 10], webm[cd + 11]]));
                    }
                }
            }
        } else if id == CLUSTER {
            for (bid, bd, bl) in children(webm, d, to) {
                if bid == SIMPLE_BLOCK && bl > BLOCK_HEADER && bd + bl <= webm.len() {
                    out.push(&webm[bd + BLOCK_HEADER..bd + bl]);
                }
            }
        }
    }
    Ok((out, pre_skip))
}

/// Where to end a stretch of `pcm`: the middle of the quietest moment in its
/// last `CUT_WITHIN_SECONDS`, so a word is rarely cut in two.
pub fn quiet_cut(pcm: &[f32]) -> usize {
    let window = (QUIET_SECONDS * MODEL_RATE as f64) as usize;
    let from = pcm.len().saturating_sub(CUT_WITHIN_SECONDS * MODEL_RATE);
    if pcm.len() - from <= window {
        return pcm.len();
    }
    let step = window / 4;
    let mut best = (f32::INFINITY, pcm.len());
    let mut at = from;
    while at + window <= pcm.len() {
        let energy: f32 = pcm[at..at + window].iter().map(|s| s * s).sum();
        if energy < best.0 {
            best = (energy, at + window / 2);
        }
        at += step;
    }
    best.1
}

/// A stored recording, decoded a stretch at a time for the speech model.
pub struct Stretches<'a> {
    packets: Vec<&'a [u8]>,
    next: usize,
    decoder: OpusDecoder,
    /// Samples still to drop: the encoder's delay.
    skip: usize,
    /// Decoded and not yet handed out.
    held: Vec<f32>,
    /// Samples handed out so far.
    given: usize,
    /// The recording's length in samples, by its packets.
    total: usize,
}

impl<'a> Stretches<'a> {
    pub fn new(webm: &'a [u8]) -> Result<Stretches<'a>> {
        let (packets, pre_skip) = packets(webm)?;
        if packets.is_empty() {
            return Err("the recording is empty".into());
        }
        let decoder = OpusDecoder::new(MODEL_RATE as i32, 1).map_err(|e| e.to_string())?;
        // Our packets are 20 ms each.
        let total = packets.len() * MODEL_RATE / 50;
        Ok(Stretches { packets, next: 0, decoder, skip: pre_skip * MODEL_RATE / 48_000, held: Vec::new(), given: 0, total })
    }

    /// The recording's length in seconds.
    pub fn seconds(&self) -> f64 {
        self.total as f64 / MODEL_RATE as f64
    }

    /// The next stretch and the second it starts at; None at the end.
    pub fn next_stretch(&mut self) -> Result<Option<(f64, Vec<f32>)>> {
        let want = STRETCH_SECONDS * MODEL_RATE;
        // At most 120 ms a packet.
        let mut frame = vec![0f32; MODEL_RATE * 120 / 1000];
        while self.held.len() < want && self.next < self.packets.len() {
            let n = self.decoder.decode(self.packets[self.next], frame.len(), &mut frame).map_err(|e| format!("the recording can't be decoded: {e}"))?;
            self.next += 1;
            let drop = self.skip.min(n);
            self.skip -= drop;
            self.held.extend_from_slice(&frame[drop..n]);
        }
        if self.held.is_empty() {
            return Ok(None);
        }
        let last = self.next >= self.packets.len();
        let cut = if last { self.held.len() } else { quiet_cut(&self.held) };
        let rest = self.held.split_off(cut);
        let stretch = std::mem::replace(&mut self.held, rest);
        let start = self.given as f64 / MODEL_RATE as f64;
        self.given += stretch.len();
        Ok(Some((start, stretch)))
    }
}

/// What the model heard, a stretch of speech at a time, with its seconds.
#[derive(Debug, Clone, PartialEq)]
pub struct Heard {
    pub start: f64,
    pub end: f64,
    pub text: String,
}

/// A silence this long between what was said starts a new paragraph.
const PARAGRAPH_AFTER_SECONDS: f64 = 2.0;

/// The transcript: what was heard, in order, a new paragraph after each long silence.
pub fn transcript(heard: &[Heard]) -> String {
    let mut out = String::new();
    let mut last_end: Option<f64> = None;
    for h in heard {
        let text = h.text.trim();
        // The model's notes on what isn't speech: "[BLANK_AUDIO]", "(music)".
        let note = (text.starts_with('[') && text.ends_with(']')) || (text.starts_with('(') && text.ends_with(')'));
        if text.is_empty() || note {
            continue;
        }
        if let Some(end) = last_end {
            out.push_str(if h.start - end >= PARAGRAPH_AFTER_SECONDS { "\n\n" } else { " " });
        }
        out.push_str(text);
        last_end = Some(h.end);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::audio::encode::{OpusStream, SAMPLE_RATE};

    fn tone(seconds: f64, hz: f64) -> Vec<i16> {
        let n = (seconds * f64::from(SAMPLE_RATE)) as usize;
        (0..n).map(|i| ((i as f64 / f64::from(SAMPLE_RATE) * hz * std::f64::consts::TAU).sin() * 8000.0) as i16).collect()
    }

    #[test]
    fn bytes_become_samples() {
        assert_eq!(samples(&[0x01, 0x00, 0xFF, 0xFF, 0x00, 0x80, 0x7F]), vec![1, -1, i16::MIN]);
    }

    // Spec: VOICE-2
    #[test]
    fn a_recording_comes_back_at_the_models_rate_and_its_length() {
        let mut s = OpusStream::new().unwrap();
        s.push(&tone(2.0, 220.0)).unwrap();
        s.silence(1.0).unwrap();
        let (webm, seconds, _) = s.finish("Voice note").unwrap();
        let mut stretches = Stretches::new(&webm).unwrap();
        assert!((stretches.seconds() - seconds).abs() < 0.1, "{} against {seconds}", stretches.seconds());
        let (start, pcm) = stretches.next_stretch().unwrap().unwrap();
        assert_eq!(start, 0.0);
        let got = pcm.len() as f64 / MODEL_RATE as f64;
        assert!((got - seconds).abs() < 0.1, "{got} s decoded of {seconds}");
        // Loud where the tone is, quiet where the silence is.
        let power = |p: &[f32]| p.iter().map(|x| x * x).sum::<f32>() / p.len() as f32;
        assert!(power(&pcm[MODEL_RATE / 2..MODEL_RATE * 3 / 2]) > 0.01);
        assert!(power(&pcm[MODEL_RATE * 5 / 2..]) < 0.0001);
        assert!(stretches.next_stretch().unwrap().is_none());
        assert!(Stretches::new(b"not a recording").is_err());
    }

    #[test]
    fn a_long_recording_is_cut_where_its_quiet() {
        // Six minutes: sound, with a second of silence 10 s before five minutes.
        let mut s = OpusStream::new().unwrap();
        s.push(&tone(290.0, 220.0)).unwrap();
        s.silence(1.0).unwrap();
        s.push(&tone(69.0, 220.0)).unwrap();
        let (webm, _, _) = s.finish("Voice note").unwrap();
        let mut stretches = Stretches::new(&webm).unwrap();
        let (_, first) = stretches.next_stretch().unwrap().unwrap();
        let cut = first.len() as f64 / MODEL_RATE as f64;
        assert!((290.0..=291.0).contains(&cut), "cut at {cut} s");
        let (start, second) = stretches.next_stretch().unwrap().unwrap();
        assert!((start - cut).abs() < 0.001);
        let all = (first.len() + second.len()) as f64 / MODEL_RATE as f64;
        assert!((all - 360.0).abs() < 0.1, "{all} s in all");
        assert!(stretches.next_stretch().unwrap().is_none());
    }

    // Spec: VOICE-6
    #[test]
    fn the_transcript_is_what_was_said_in_paragraphs() {
        let h = |start: f64, end: f64, text: &str| Heard { start, end, text: text.into() };
        let heard = [h(0.0, 2.0, " Det første."), h(2.1, 4.0, " Og mere."), h(4.0, 5.0, "[BLANK_AUDIO]"), h(8.0, 9.0, " Then English.")];
        assert_eq!(transcript(&heard), "Det første. Og mere.\n\nThen English.");
        assert_eq!(transcript(&[h(0.0, 1.0, " (music) ")]), "");
    }
}
