import { useState } from "react";
import { InfoButton } from "../components/InfoButton";
import { BackToSettings } from "../components/SettingsRows";
import { messageOf, useNotedProblem } from "../lib/diagnostics";
import { downloadVoiceModel, removeVoiceModel, useVoiceModel } from "../lib/voice";
import { megabytes } from "../lib/voiceModel";
import "./AiScreens.css";

// Spec: APP-8, VOICE-4, VOICE-8
/** Settings → Voice notes: whether this device has the speech model that transcribes them, and getting it. */
export default function VoiceSettingsPage() {
  const { status, problem } = useVoiceModel();
  // Spec: DIAG-1
  const [error, setError] = useNotedProblem("voice");
  const [removing, setRemoving] = useState(false);
  const shown = error ?? problem;

  const line =
    status === null
      ? null
      : status.present
        ? `The speech model is on this device (${megabytes(status.bytes)}).`
        : status.downloading
          ? `Downloading the speech model: ${megabytes(status.received)} of ${megabytes(status.bytes)}`
          : status.received > 0
            ? `The download stopped at ${megabytes(status.received)} of ${megabytes(status.bytes)}.`
            : "The speech model isn't on this device yet.";

  return (
    <div className="screen ai-screen">
      <BackToSettings />
      <div className="with-info">
        <h1>Voice notes</h1>
        {/* Spec: APP-9 */}
        <InfoButton title="Voice notes">
          <p>
            A voice note in a page records what you say and writes it down. The writing down happens on this device, by a speech model it
            downloads once: nothing you say is sent anywhere to be transcribed.
          </p>
          <p>
            The model is Whisper (large-v3-turbo), which finds the language itself, Danish and English among them. Each device that should
            transcribe needs its own copy; a device without it still records and plays voice notes, and another of your devices can transcribe
            them.
          </p>
          <p>The download is about {status ? megabytes(status.bytes) : "570 MB"}, from Hugging Face; it carries on where it stopped if the connection drops.</p>
        </InfoButton>
      </div>

      {status === null ? null : (
        <section className="ai-section">
          <p className="lean-setting-line">{line}</p>
          {status.downloading ? (
            <progress className="voice-download" max={status.bytes} value={status.received} aria-label="The download" />
          ) : status.present ? (
            <div className="ai-row">
              <button
                type="button"
                className="ai-button ghost"
                disabled={removing}
                onClick={() => {
                  setRemoving(true);
                  setError(null);
                  removeVoiceModel()
                    .catch((e: unknown) => setError(messageOf(e)))
                    .finally(() => setRemoving(false));
                }}
              >
                Remove it from this device
              </button>
            </div>
          ) : (
            <div className="ai-row">
              <button
                type="button"
                className="ai-button"
                onClick={() => {
                  setError(null);
                  void downloadVoiceModel();
                }}
              >
                {status.received > 0 ? "Carry on downloading" : `Download the speech model (${megabytes(status.bytes)})`}
              </button>
            </div>
          )}
          {shown ? <p className="ai-error">{shown}</p> : null}
        </section>
      )}
    </div>
  );
}
