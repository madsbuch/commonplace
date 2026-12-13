import { useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import {
  AUDIO_TABLES,
  clearDoneStudioJobs,
  enqueueStudioJob,
  getReading,
  recordingPieces,
  removeStudioJob,
  reorderStudioJob,
  retryStudioJob,
  setStudioPaused,
  startReading,
  useStudio,
} from "../lib/audio";
import {
  buildStudioChapterTree,
  clock,
  estimateOpusBytes,
  formatDurationRough,
  formatModelBytes,
  type StudioChapterNode,
} from "../lib/audioModel";
import { KIND_NAMES, LIBRARY_TABLES, listItems, type LibraryItem } from "../lib/library";
import { useTablesVersion } from "../lib/live";
import { errorMessage } from "../lib/openrouter";
import type { Recording, StudioJobView, StudioScriptMode, TocEntry } from "../lib/schemas";

function engineLabel(engine: string): string {
  if (engine === "cuda") return "On-device Qwen3-TTS · NVIDIA GPU";
  if (engine === "metal") return "On-device Qwen3-TTS · Apple Metal";
  if (engine === "cpu") return "On-device Qwen3-TTS · CPU";
  return "OpenRouter cloud speech";
}

function jobStateLabel(job: StudioJobView, paused: boolean): string {
  if (job.state === "running") return "Generating";
  if (job.state === "done") return "Finished";
  if (job.state === "failed") return "Failed";
  return paused ? "Paused" : "Queued";
}

function ChapterRowCheckbox(props: {
  checked: boolean;
  indeterminate: boolean;
  label: string;
  onToggle: () => void;
}) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = props.indeterminate;
  }, [props.indeterminate]);
  return (
    <input
      ref={ref}
      type="checkbox"
      checked={props.checked}
      aria-label={props.label}
      onChange={props.onToggle}
    />
  );
}

// Spec: AUD-21
/** Batch audiobook studio: chapter-tree selector, direct-prose vs script-LLM mode, and persistent pausable queue. */
export function AudioStudio(props: { initialItemId?: string | null }) {
  const studio = useStudio();
  const version = useTablesVersion([...LIBRARY_TABLES, ...AUDIO_TABLES]);
  const [items, setItems] = useState<LibraryItem[]>([]);
  const [filter, setFilter] = useState("");
  const [selectedItemId, setSelectedItemId] = useState<string>(props.initialItemId ?? "");
  const [reading, setReading] = useState<Recording | null>(null);
  const [toc, setToc] = useState<TocEntry[]>([]);
  const [madePieces, setMadePieces] = useState<ReadonlyMap<string, number>>(new Map());
  const [loadingChapters, setLoadingChapters] = useState(false);
  const [chapterError, setChapterError] = useState<string | null>(null);
  const [checkedChapters, setCheckedChapters] = useState<ReadonlySet<number>>(new Set());
  const [mode, setMode] = useState<StudioScriptMode>("llm");
  const [busyAction, setBusyAction] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const initializedSelectionFor = useRef<string | null>(null);

  useEffect(() => {
    if (props.initialItemId) setSelectedItemId(props.initialItemId);
  }, [props.initialItemId]);

  useEffect(() => {
    let live = true;
    void listItems().then((all) => {
      if (!live) return;
      const eligible = all
        .filter((i) => i.kind !== "summary" && i.kind !== "thread")
        .sort((a, b) => {
          // Put books first, then most recently updated.
          const aBook = a.kind === "book" ? 0 : 1;
          const bBook = b.kind === "book" ? 0 : 1;
          if (aBook !== bBook) return aBook - bBook;
          return b.updatedAt.localeCompare(a.updatedAt);
        });
      setItems(eligible);
      setSelectedItemId((cur) => {
        if (cur && eligible.some((e) => e.id === cur)) return cur;
        return props.initialItemId && eligible.some((e) => e.id === props.initialItemId)
          ? props.initialItemId
          : (eligible[0]?.id ?? "");
      });
    });
    return () => {
      live = false;
    };
  }, [version, props.initialItemId]);

  const filteredItems = useMemo(() => {
    const q = filter.trim().toLowerCase();
    if (!q) return items;
    return items.filter(
      (i) => i.title.toLowerCase().includes(q) || i.authors.toLowerCase().includes(q) || KIND_NAMES[i.kind].toLowerCase().includes(q),
    );
  }, [items, filter]);

  const selectedItem = useMemo(
    () => items.find((i) => i.id === selectedItemId) ?? null,
    [items, selectedItemId],
  );

  // Load existing reading + pieces whenever the selected item changes or pieces arrive.
  useEffect(() => {
    let live = true;
    setChapterError(null);
    if (!selectedItemId) {
      setReading(null);
      setToc([]);
      setMadePieces(new Map());
      return;
    }
    const item = items.find((i) => i.id === selectedItemId);
    setToc(item?.toc ?? []);
    void getReading(selectedItemId).then(async (rec) => {
      if (!live) return;
      if (rec?.script && rec.durationSeconds === null) {
        const pieces = await recordingPieces(rec.id);
        if (!live) return;
        setReading(rec);
        setMadePieces(pieces);
      } else {
        setReading(null);
        setMadePieces(new Map());
      }
    });
    return () => {
      live = false;
    };
  }, [selectedItemId, items, version]);

  const loadItemChapters = async (itemId: string) => {
    setLoadingChapters(true);
    setChapterError(null);
    try {
      await startReading(itemId);
      const rec = await getReading(itemId);
      if (rec?.script) {
        const pieces = await recordingPieces(rec.id);
        setReading(rec);
        setMadePieces(pieces);
      }
    } catch (e) {
      setChapterError(errorMessage(e));
    } finally {
      setLoadingChapters(false);
    }
  };

  // Auto-load chapters if the user explicitly clicked "Produce in Studio…" from a book.
  useEffect(() => {
    if (
      props.initialItemId &&
      props.initialItemId === selectedItemId &&
      selectedItem &&
      reading === null &&
      !loadingChapters &&
      !chapterError
    ) {
      void loadItemChapters(selectedItemId);
    }
    // Only auto-trigger on explicit item hand-off.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.initialItemId, selectedItemId, selectedItem]);

  const nodes: StudioChapterNode[] = useMemo(() => {
    if (!reading?.script) return [];
    return buildStudioChapterTree(toc, reading.script, madePieces, reading.id);
  }, [toc, reading, madePieces]);

  const queuedJobForSelected = useMemo(
    () => (reading ? studio?.jobs.find((j) => j.recordingId === reading.id) ?? null : null),
    [studio, reading],
  );

  // Initialize checked chapters when switching to a newly loaded book.
  useEffect(() => {
    if (!reading || nodes.length === 0) return;
    if (initializedSelectionFor.current === reading.id) return;
    initializedSelectionFor.current = reading.id;
    if (queuedJobForSelected && queuedJobForSelected.chapters.length > 0) {
      setCheckedChapters(new Set(queuedJobForSelected.chapters));
      setMode(queuedJobForSelected.mode);
      return;
    }
    const rec = nodes.filter((n) => n.recommended && n.made < 1).map((n) => n.chapterIndex);
    setCheckedChapters(new Set(rec.length > 0 ? rec : nodes.filter((n) => n.recommended).map((n) => n.chapterIndex)));
  }, [reading, nodes, queuedJobForSelected]);

  const toggleNode = (node: StudioChapterNode) => {
    setCheckedChapters((prev) => {
      const next = new Set(prev);
      const allChecked = node.subtreeIndices.every((idx) => prev.has(idx));
      for (const idx of node.subtreeIndices) {
        if (allChecked) next.delete(idx);
        else next.add(idx);
      }
      return next;
    });
  };

  const applyPreset = (kind: "recommended" | "unmade" | "all" | "none") => {
    if (kind === "none") {
      setCheckedChapters(new Set());
      return;
    }
    if (kind === "all") {
      setCheckedChapters(new Set(nodes.map((n) => n.chapterIndex)));
      return;
    }
    if (kind === "unmade") {
      setCheckedChapters(new Set(nodes.filter((n) => n.recommended && n.made < 1).map((n) => n.chapterIndex)));
      return;
    }
    setCheckedChapters(new Set(nodes.filter((n) => n.recommended).map((n) => n.chapterIndex)));
  };

  const selectionStats = useMemo(() => {
    const picked = nodes.filter((n) => checkedChapters.has(n.chapterIndex));
    let unmadeSeconds = 0;
    let totalSeconds = 0;
    let unwrittenChunks = 0;
    let unmadeChapters = 0;
    for (const n of picked) {
      totalSeconds += n.estimatedSeconds;
      const rem = n.estimatedSeconds * (1 - n.made);
      unmadeSeconds += rem;
      unwrittenChunks += n.unwrittenChunks;
      if (n.made < 1) unmadeChapters += 1;
    }
    return {
      selectedCount: picked.length,
      unmadeChapters,
      totalSeconds,
      unmadeSeconds,
      unwrittenChunks,
      estimatedBytes: estimateOpusBytes(unmadeSeconds),
    };
  }, [nodes, checkedChapters]);

  const handleEnqueue = async () => {
    if (!selectedItem || !reading || selectionStats.selectedCount === 0) return;
    setBusyAction(true);
    setActionError(null);
    try {
      await enqueueStudioJob({
        recordingId: reading.id,
        itemId: selectedItem.id,
        title: selectedItem.title,
        chapters: [...checkedChapters].sort((a, b) => a - b),
        mode,
      });
    } catch (e) {
      setActionError(errorMessage(e));
    } finally {
      setBusyAction(false);
    }
  };

  const jobs = studio?.jobs ?? [];
  const hasActive = jobs.some((j) => j.state === "running" || j.state === "queued");
  const hasDone = jobs.some((j) => j.state === "done");

  return (
    <div className="studio-root">
      {/* Queue panel */}
      <section className="studio-card" aria-label="Production queue">
        <div className="studio-card-head">
          <div>
            <h2>Production queue</h2>
            <p className="muted studio-engine-line">
              {studio ? engineLabel(studio.engine) : "Loading studio…"}
              {studio?.engine === "openrouter" ? (
                <>
                  {" · "}
                  <Link to="/settings/ai">Enable free on-device Qwen3-TTS</Link>
                </>
              ) : null}
            </p>
          </div>
          <div className="studio-queue-controls">
            {hasActive ? (
              <button
                type="button"
                onClick={() => void setStudioPaused(!(studio?.paused ?? false))}
              >
                {studio?.paused ? "Resume queue" : "Pause queue"}
              </button>
            ) : null}
            {hasDone ? (
              <button type="button" onClick={() => void clearDoneStudioJobs()}>
                Clear finished
              </button>
            ) : null}
          </div>
        </div>

        {jobs.length === 0 ? (
          <p className="muted studio-empty">
            No books queued on this device yet. Pick a book below, choose which chapters to include, and queue it to generate in the background.
          </p>
        ) : (
          <ol className="studio-queue-list">
            {jobs.map((job, idx) => {
              const pct = Math.round(job.progress * 100);
              const badge = jobStateLabel(job, studio?.paused ?? false);
              return (
                <li key={job.recordingId} className={`studio-job studio-job-${job.state}`}>
                  <div className="studio-job-top">
                    <div className="studio-job-title-wrap">
                      <Link to={`/audio/${job.recordingId}`} className="studio-job-title">
                        {job.title}
                      </Link>
                      <span className={`studio-badge studio-badge-${job.state}`}>{badge}</span>
                      <span className="studio-pill">
                        {job.mode === "direct" ? "Direct prose · offline" : "Script LLM"}
                      </span>
                    </div>
                    <div className="studio-job-actions">
                      {job.state === "queued" && idx > 0 ? (
                        <button
                          type="button"
                          aria-label={`Move ${job.title} up`}
                          title="Move earlier in queue"
                          onClick={() => void reorderStudioJob(job.recordingId, -1)}
                        >
                          ↑
                        </button>
                      ) : null}
                      {job.state === "queued" && idx < jobs.length - 1 ? (
                        <button
                          type="button"
                          aria-label={`Move ${job.title} down`}
                          title="Move later in queue"
                          onClick={() => void reorderStudioJob(job.recordingId, 1)}
                        >
                          ↓
                        </button>
                      ) : null}
                      {job.state === "failed" ? (
                        <button type="button" onClick={() => void retryStudioJob(job.recordingId)}>
                          Retry
                        </button>
                      ) : null}
                      <button
                        type="button"
                        aria-label={`Remove ${job.title} from queue`}
                        title="Remove from queue (keeps already-made audio)"
                        onClick={() => void removeStudioJob(job.recordingId)}
                      >
                        Remove
                      </button>
                    </div>
                  </div>

                  <div className="progress-bar" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}>
                    <div style={{ width: `${pct}%` }} />
                  </div>

                  <div className="studio-job-meta muted">
                    <span>
                      {job.doneChapters}/{job.totalChapters} chapters · {pct}%
                    </span>
                    {job.totalSeconds > 0 ? (
                      <span>
                        {clock(job.doneSeconds)} / ~{clock(job.totalSeconds)} audio
                      </span>
                    ) : null}
                    {job.state === "running" && job.activeChapter ? (
                      <span className="studio-active-ch">Now: {job.activeChapter}</span>
                    ) : null}
                    {job.rateRt ? <span>{job.rateRt.toFixed(1)}× real-time</span> : null}
                    {job.state === "running" && job.etaSeconds !== null && job.etaSeconds > 2 ? (
                      <span>~{formatDurationRough(job.etaSeconds)} left</span>
                    ) : null}
                  </div>
                  {job.error ? <p className="ai-error">{job.error}</p> : null}
                </li>
              );
            })}
          </ol>
        )}
      </section>

      {/* Book & Chapter picker */}
      <section className="studio-card" aria-label="Prepare a book for audio">
        <div className="studio-card-head">
          <h2>Prepare a book or paper</h2>
        </div>

        {items.length === 0 ? (
          <p className="muted">
            Your library is empty. <Link to="/library">Add a book or paper</Link> first.
          </p>
        ) : (
          <>
            <div className="studio-picker-row">
              {items.length > 6 ? (
                <input
                  type="search"
                  className="studio-filter-input"
                  placeholder="Filter books & papers…"
                  aria-label="Filter library items"
                  value={filter}
                  onChange={(e) => setFilter(e.target.value)}
                />
              ) : null}
              <select
                className="studio-item-select"
                aria-label="Choose a book or paper"
                value={selectedItemId}
                onChange={(e) => {
                  initializedSelectionFor.current = null;
                  setSelectedItemId(e.target.value);
                }}
              >
                {filteredItems.map((i) => (
                  <option key={i.id} value={i.id}>
                    {i.title} ({KIND_NAMES[i.kind]}
                    {i.pages ? `, ${i.pages} pp` : ""})
                  </option>
                ))}
              </select>
            </div>

            {selectedItem && !reading ? (
              <div className="studio-load-box">
                <p className="muted">
                  Extract chapters from <strong>{selectedItem.title}</strong> to pick sections, skip front/back matter, and estimate length.
                </p>
                <button
                  type="button"
                  className="button-primary"
                  disabled={loadingChapters}
                  onClick={() => void loadItemChapters(selectedItem.id)}
                >
                  {loadingChapters ? "Reading chapters…" : "Load chapters"}
                </button>
                {chapterError ? <p className="ai-error">{chapterError}</p> : null}
              </div>
            ) : null}

            {selectedItem && reading && nodes.length > 0 ? (
              <>
                <div className="studio-mode-group" role="radiogroup" aria-label="Script preparation mode">
                  <label className={mode === "llm" ? "studio-mode-option selected" : "studio-mode-option"}>
                    <input
                      type="radio"
                      name="studio-mode"
                      checked={mode === "llm"}
                      onChange={() => setMode("llm")}
                    />
                    <div>
                      <strong>Script LLM (math &amp; science)</strong>
                      <span className="muted">
                        Speaks formulas aloud and strips PDF clutter via OpenRouter, pipelined 3 chunks ahead so the GPU stays busy.
                      </span>
                    </div>
                  </label>
                  <label className={mode === "direct" ? "studio-mode-option selected" : "studio-mode-option"}>
                    <input
                      type="radio"
                      name="studio-mode"
                      checked={mode === "direct"}
                      onChange={() => setMode("direct")}
                    />
                    <div>
                      <strong>Direct prose (offline, $0)</strong>
                      <span className="muted">
                        Fast pure-Rust cleanup (de-hyphenates lines, drops page numbers, URLs &amp; citations) with zero LLM calls. Best for non-math books.
                      </span>
                    </div>
                  </label>
                </div>

                <div className="studio-chapters-head">
                  <span className="studio-chapters-label">
                    Chapters ({nodes.length})
                  </span>
                  <div className="studio-preset-buttons">
                    <button type="button" onClick={() => applyPreset("recommended")}>
                      Recommended
                    </button>
                    <button type="button" onClick={() => applyPreset("unmade")}>
                      Unmade
                    </button>
                    <button type="button" onClick={() => applyPreset("all")}>
                      All
                    </button>
                    <button type="button" onClick={() => applyPreset("none")}>
                      None
                    </button>
                  </div>
                </div>

                <ul className="studio-chapter-tree" aria-label="Book chapters">
                  {nodes.map((node) => {
                    const checkedCount = node.subtreeIndices.filter((idx) => checkedChapters.has(idx)).length;
                    const allChecked = checkedCount === node.subtreeIndices.length;
                    const someChecked = checkedCount > 0 && !allChecked;
                    const doneLabel =
                      node.made >= 1
                        ? "Done"
                        : node.made > 0
                          ? `${Math.round(node.made * 100)}%`
                          : null;
                    return (
                      <li
                        key={node.chapterIndex}
                        className={!node.recommended ? "studio-ch-row skippable" : "studio-ch-row"}
                        style={{ paddingLeft: 8 + node.depth * 18 }}
                      >
                        <label className="studio-ch-label">
                          <ChapterRowCheckbox
                            checked={allChecked}
                            indeterminate={someChecked}
                            label={node.title}
                            onToggle={() => toggleNode(node)}
                          />
                          <span className="studio-ch-title">{node.title}</span>
                          {!node.recommended ? <span className="studio-ch-skip-tag">front/back</span> : null}
                        </label>
                        <span className="studio-ch-meta muted">
                          {node.estimatedSeconds > 0 ? `~${formatDurationRough(node.estimatedSeconds)}` : ""}
                          {doneLabel ? <span className={node.made >= 1 ? "studio-ch-done" : "studio-ch-part"}>{doneLabel}</span> : null}
                        </span>
                      </li>
                    );
                  })}
                </ul>

                <div className="studio-footer">
                  <div className="studio-estimates muted">
                    <strong>
                      {selectionStats.selectedCount} of {nodes.length} chapters selected
                    </strong>
                    <span>
                      {selectionStats.unmadeChapters === 0
                        ? "All selected chapters are already made."
                        : `~${formatDurationRough(selectionStats.unmadeSeconds)} unmade audio · ~${formatModelBytes(selectionStats.estimatedBytes)} Opus · ${
                            mode === "direct"
                              ? "offline · $0"
                              : `${selectionStats.unwrittenChunks} script chunks to prep`
                          }`}
                    </span>
                  </div>
                  <button
                    type="button"
                    className="button-primary"
                    disabled={busyAction || selectionStats.selectedCount === 0 || selectionStats.unmadeChapters === 0}
                    onClick={() => void handleEnqueue()}
                  >
                    {busyAction
                      ? "Queuing…"
                      : queuedJobForSelected
                        ? "Update queued chapters"
                        : hasActive
                          ? "Add to queue"
                          : "Start generating"}
                  </button>
                </div>
                {actionError ? <p className="ai-error">{actionError}</p> : null}
              </>
            ) : null}
          </>
        )}
      </section>
    </div>
  );
}
