import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { AudioStudio } from "../components/AudioStudio";
import { InfoButton } from "../components/InfoButton";
import { MadeBar } from "../components/MadeBar";
import { SummarizeDialog } from "../components/SummarizeDialog";
import { useQueryParam } from "../lib/address";
import { AUDIO_TABLES, listRecordings, recordingsMade, useStudio } from "../lib/audio";
import { clock } from "../lib/audioModel";
import { LIBRARY_TABLES } from "../lib/library";
import { useTablesVersion } from "../lib/live";
import { usePlayer } from "../lib/player";
import type { ChapterMade, Recording } from "../lib/schemas";
import { lastListenedLabel } from "../lib/summaryHtml";

/** "Made as you listen, 40% made" and the like: how a recording stands. */
export function recordingState(r: Recording): string {
  const pct = `${Math.round(r.progress * 100)}%`;
  if (r.status === "writing") return "Writing the script";
  // Spec: AUD-6, AUD-13
  if (r.status === "listening") return r.progress > 0 ? `Made as you listen, ${pct} made` : "Made as you listen";
  if (r.status === "making" || r.status === "speaking") return `Making all of it, ${pct}`;
  if (r.status === "failed") return "Couldn't be made";
  return r.durationSeconds ? clock(r.durationSeconds) : "All made";
}

// Spec: AUD-1, AUD-21, APP-12
/** The audio library & Studio: listen ordered by most recently played, or batch-produce whole books in Studio. */
export default function AudioPage() {
  const version = useTablesVersion([...AUDIO_TABLES, ...LIBRARY_TABLES]);
  const player = usePlayer();
  const studio = useStudio();
  const [viewParam, setViewParam] = useQueryParam("view");
  const [itemParam] = useQueryParam("item");
  const view: "listen" | "studio" = viewParam === "studio" ? "studio" : "listen";
  const [recordings, setRecordings] = useState<Recording[] | null>(null);
  const [summarizing, setSummarizing] = useState(false);

  const activeStudioCount = (studio?.jobs ?? []).filter((j) => j.state === "running" || j.state === "queued").length;
  const studioRunning = !(studio?.paused ?? false) && (studio?.jobs ?? []).some((j) => j.state === "running");

  // Spec: AUD-22
  const [made, setMade] = useState<ReadonlyMap<string, ChapterMade[]>>(new Map());

  useEffect(() => {
    let live = true;
    void Promise.all([listRecordings(), recordingsMade()]).then(([r, m]) => {
      if (!live) return;
      setRecordings(r);
      setMade(m);
    });
    return () => {
      live = false;
    };
  }, [version]);

  return (
    <div className={view === "studio" ? "screen screen-studio" : "screen"}>
      <div className="library-head">
        <div className="with-info">
          <h1>Audio</h1>
          {/* Spec: APP-9 */}
          <InfoButton title="The audio library">
            <p>
              Papers and books read aloud, plus AI Summaries you can both read as Library documents and listen to. Everything is ordered by what you
              last listened to so you can jump straight back in.
            </p>
            <p>
              Use <strong>Studio</strong> to pick exact chapters of whole books, skip front/back matter, choose Script LLM or offline Direct prose,
              and generate them in a persistent, pausable queue that syncs offline to your phone.
            </p>
          </InfoButton>
        </div>
        <div className="audio-head-actions">
          <div className="segmented" role="tablist" aria-label="Audio view">
            <button
              type="button"
              role="tab"
              aria-selected={view === "listen"}
              onClick={() => setViewParam(null)}
            >
              Listen
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={view === "studio"}
              onClick={() => setViewParam("studio")}
            >
              Studio
              {activeStudioCount > 0 ? (
                <span className={studioRunning ? "studio-tab-badge running" : "studio-tab-badge"}>
                  {activeStudioCount}
                </span>
              ) : null}
            </button>
          </div>
          <button type="button" className="button-primary" onClick={() => setSummarizing(true)}>
            Summarize papers…
          </button>
        </div>
      </div>

      {view === "studio" ? (
        <AudioStudio initialItemId={itemParam} recordings={recordings ?? []} />
      ) : (
        <>
          {recordings && recordings.length === 0 ? <p className="muted">No recordings yet.</p> : null}
          <ul className="library-list">
            {(recordings ?? []).map((r) => {
              const active = player.recordingId === r.id;
              const heardLabel = lastListenedLabel(r.lastListenedAt);
              const kindLabel = r.kind === "summary" ? `AI Summary${r.minutes ? ` · ${r.minutes} min` : ""}` : r.durationSeconds !== null ? "Read aloud" : "Reading";
              return (
                <li key={r.id}>
                  <Link to={`/audio/${r.id}`} className="library-row">
                    <span className="library-title">
                      {r.title}
                      {active ? <span className="audio-playing-badge">{player.playing ? "Playing" : "Paused"}</span> : null}
                    </span>
                    <span className="library-meta muted">
                      {[kindLabel, heardLabel, recordingState(r)].filter(Boolean).join(" · ")}
                    </span>
                    {/* Spec: AUD-22 */}
                    <MadeBar chapters={made.get(r.id) ?? []} />
                  </Link>
                </li>
              );
            })}
          </ul>
        </>
      )}
      {summarizing ? <SummarizeDialog onClose={() => setSummarizing(false)} /> : null}
    </div>
  );
}
