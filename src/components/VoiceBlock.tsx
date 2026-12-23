// ---------------------------------------------------------------------------
// A voice note in the editor (VOICE-1 to VOICE-8): a button to record, then
// the recording to play and its transcript to read and correct.
//
// What the note is doing (recording, being transcribed) is kept outside the
// component (src/lib/voice.ts), so it goes on when the editor re-creates the
// block or the page is left; this shows it, and writes what it yields (the
// recording's length, the transcript) through the editor, as typing is.
// ---------------------------------------------------------------------------

import { useEffect, useRef, useState } from "react";
import { dbId } from "../blocks/ids";
import { messageOf } from "../lib/diagnostics";
import { useCollapsed } from "../lib/collapse";
import { go } from "../lib/navigation";
import {
  discardRecording,
  dismissVoiceProblem,
  recordingBlock,
  startRecording,
  stopRecording,
  takeVoice,
  transcribe,
  useVoice,
  useVoiceModel,
  voiceAudio,
} from "../lib/voice";
import { clock, languageName, standing, type VoiceChange } from "../lib/voiceModel";
import { CollapseToggle } from "./CollapseToggle";
import { MicIcon, PauseIcon, PlayIcon } from "./Icons";
import { InfoButton } from "./InfoButton";

const StopIcon = () => (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
    <rect x="5" y="5" width="14" height="14" rx="2.5" />
  </svg>
);

function About() {
  return (
    <InfoButton title="Voice notes">
      <p>A voice note keeps what you said, as sound, and what it says, as text. The recording syncs to your other devices, where it plays too.</p>
      <p>
        The transcript is written on this device once the recording ends, by a speech model the device downloads once (Settings → Voice notes).
        Nothing you say is sent anywhere to be transcribed. It finds the language itself, Danish and English among them.
      </p>
      <p>The transcript is yours to correct: it's the note's text, kept in the page's history like the rest. Transcribing again replaces it.</p>
      <p>Recording goes on while the app is in front, on this page. Leaving the page ends the recording and keeps it.</p>
    </InfoButton>
  );
}

/** The recording, to play: fetched from this device's database the first time it's played. */
function Player(props: { blockId: string; seconds: number; onProblem: (message: string | null) => void }) {
  const { blockId, onProblem } = props;
  const audio = useRef<HTMLAudioElement | null>(null);
  const url = useRef<string | null>(null);
  const [playing, setPlaying] = useState(false);
  const [at, setAt] = useState(0);
  const [length, setLength] = useState(props.seconds);

  useEffect(() => setLength(props.seconds), [props.seconds]);
  useEffect(
    () => () => {
      audio.current?.pause();
      if (url.current) URL.revokeObjectURL(url.current);
    },
    [],
  );

  async function element(): Promise<HTMLAudioElement> {
    if (audio.current) return audio.current;
    const bytes = await voiceAudio(blockId);
    const copy = new Uint8Array(bytes.length);
    copy.set(bytes);
    url.current = URL.createObjectURL(new Blob([copy], { type: "audio/webm" }));
    const a = new Audio(url.current);
    a.ontimeupdate = () => setAt(a.currentTime);
    a.onplay = () => setPlaying(true);
    a.onpause = () => setPlaying(false);
    a.onended = () => {
      setPlaying(false);
      setAt(0);
      a.currentTime = 0;
    };
    a.ondurationchange = () => {
      if (Number.isFinite(a.duration) && a.duration > 0) setLength(a.duration);
    };
    audio.current = a;
    return a;
  }

  async function toggle() {
    onProblem(null);
    try {
      const a = await element();
      if (a.paused) await a.play();
      else a.pause();
    } catch (e) {
      onProblem(`It couldn't be played: ${messageOf(e)}`);
    }
  }

  return (
    <>
      <button type="button" className="voice-round" aria-label={playing ? "Pause" : "Play"} onClick={() => void toggle()}>
        {playing ? <PauseIcon /> : <PlayIcon />}
      </button>
      <input
        className="voice-seek"
        type="range"
        min={0}
        max={Math.max(length, 0.1)}
        step={0.1}
        value={Math.min(at, length)}
        aria-label="Where in the recording"
        onChange={(e) => {
          const to = Number(e.currentTarget.value);
          setAt(to);
          void element()
            .then((a) => {
              a.currentTime = to;
            })
            .catch((err: unknown) => onProblem(`It couldn't be played: ${messageOf(err)}`));
        }}
      />
      <span className="voice-time">
        {clock(at)} / {clock(length)}
      </span>
    </>
  );
}

/** How long it has recorded, ticking. */
function Elapsed(props: { since: number }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(t);
  }, []);
  return <span className="voice-time">{clock((now - props.since) / 1000)}</span>;
}

// Spec: VOICE-1, VOICE-2, VOICE-3, VOICE-6, VOICE-7, VOICE-8, BLK-8
export function VoiceBlock(props: {
  editorId: string;
  text: string;
  seconds: number;
  language: string;
  model: string;
  collapsed: boolean;
  editable: boolean;
  onChange: (changed: VoiceChange & { collapsed?: boolean }) => void;
}) {
  const blockId = dbId(props.editorId);
  const state = useVoice(blockId);
  const { status: model } = useVoiceModel();
  const [text, setText] = useState(props.text);
  const [focused, setFocused] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  // What arrives from elsewhere (a transcript, sync) shows when it isn't being edited here.
  useEffect(() => {
    if (!focused) setText(props.text);
  }, [props.text, focused]);

  // What the note yields is written through the editor while this is up.
  const onChange = useRef(props.onChange);
  onChange.current = props.onChange;
  const { editable } = props;
  useEffect(() => {
    if (!editable) return;
    // After this render: the editor can't be changed while it draws its blocks.
    let stop: (() => void) | null = null;
    const t = setTimeout(() => {
      stop = takeVoice(blockId, (change) => onChange.current(change));
    }, 0);
    return () => {
      clearTimeout(t);
      stop?.();
    };
  }, [blockId, editable]);

  const [collapsed, toggleCollapsed] = useCollapsed(props.collapsed, editable, (v) => props.onChange({ collapsed: v }));
  const how = standing({ seconds: props.seconds, text: props.text, model: props.model });
  const failed = state.phase === "failed" ? state.message : problem;

  async function record() {
    setProblem(null);
    dismissVoiceProblem(blockId);
    try {
      await startRecording(blockId);
    } catch (e) {
      setProblem(messageOf(e));
    }
  }

  let head;
  if (state.phase === "recording") {
    head = (
      <>
        <button type="button" className="voice-round recording" aria-label="Stop recording" onClick={() => void stopRecording(blockId)}>
          <StopIcon />
        </button>
        <span className="voice-live" aria-hidden />
        <Elapsed since={state.since} />
        <span className="voice-level" aria-hidden>
          <span style={{ width: `${Math.round(state.level * 100)}%` }} />
        </span>
        <button type="button" className="voice-quiet" onClick={() => void discardRecording(blockId)}>
          Discard
        </button>
      </>
    );
  } else if (state.phase === "saving") {
    head = <span className="voice-status busy">Keeping the recording…</span>;
  } else if (how === "empty") {
    head = (
      <>
        {props.editable ? (
          <button type="button" className="voice-record" disabled={recordingBlock() !== null} onClick={() => void record()}>
            <MicIcon />
            Record
          </button>
        ) : (
          <span className="voice-status">Nothing recorded</span>
        )}
        <span className="voice-fill" />
        <About />
      </>
    );
  } else {
    head = (
      <>
        <Player blockId={blockId} seconds={props.seconds} onProblem={setProblem} />
        {state.phase === "transcribing" ? (
          <span className="voice-status busy">Transcribing…{state.progress >= 0.01 ? ` ${Math.round(state.progress * 100)}%` : ""}</span>
        ) : how === "untranscribed" ? (
          model?.present ? (
            <button type="button" className="voice-quiet strong" onClick={() => void transcribe(blockId)}>
              Transcribe
            </button>
          ) : (
            // Spec: VOICE-8
            <button type="button" className="voice-quiet strong" onClick={() => go("/settings/voice")}>
              {model?.downloading ? "The speech model is downloading" : "Not transcribed: no speech model here"}
            </button>
          )
        ) : (
          <>
            {props.language ? <span className="voice-status">{languageName(props.language)}</span> : null}
            {props.editable && model?.present ? (
              <button type="button" className="voice-quiet" title="Replaces the transcript" onClick={() => void transcribe(blockId)}>
                Transcribe again
              </button>
            ) : null}
          </>
        )}
        <About />
      </>
    );
  }

  const hasText = how !== "empty" && state.phase !== "recording" && state.phase !== "saving";
  return (
    <div className="voice-block" contentEditable={false}>
      <div className="voice-head">
        {hasText ? <CollapseToggle what="transcript" collapsed={collapsed} onToggle={toggleCollapsed} /> : null}
        {head}
      </div>
      {failed ? (
        <p className="voice-problem" role="alert">
          {failed}{" "}
          <button
            type="button"
            className="voice-quiet"
            onClick={() => {
              setProblem(null);
              dismissVoiceProblem(blockId);
            }}
          >
            Dismiss
          </button>
        </p>
      ) : null}
      {hasText && !collapsed ? (
        <div className="voice-text" data-value={text}>
          <textarea
            className="voice-input"
            value={text}
            readOnly={!props.editable}
            rows={1}
            aria-label="Transcript"
            placeholder={state.phase === "transcribing" ? "Listening to the recording…" : how === "untranscribed" ? "No transcript yet" : "Nothing was heard"}
            onFocus={() => setFocused(true)}
            onBlur={() => setFocused(false)}
            onChange={(e) => {
              setText(e.currentTarget.value);
              props.onChange({ text: e.currentTarget.value });
            }}
          />
        </div>
      ) : null}
    </div>
  );
}
