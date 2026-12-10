//! Voice notes (VOICE-1 to VOICE-8): a block the author speaks. The web view
//! hands over what the microphone hears as PCM; it's kept as Opus in WebM
//! (`voice_audio`, synced), as the audio library's recordings are. Once a
//! recording ends it's transcribed here, on the device, by whisper.cpp with a
//! model the device downloaded once (model.rs); the transcript goes back to
//! the frontend, which writes it as the block's text. Runs on every device,
//! phones included.

pub mod model;
pub mod service;
pub mod sound;
