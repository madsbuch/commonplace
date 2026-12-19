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

type KindFilter = "all" | "book" | "other";

function engineLabel(engine: string): string {
  if (engine === "cuda") return "Qwen3-TTS · NVIDIA GPU";
  if (engine === "metal") return "Qwen3-TTS · Apple Metal";
  if (engine === "cpu") return "Qwen3-TTS · CPU";
  return "OpenRouter cloud speech";
}

function jobStateLabel(job: StudioJobView, paused: boolean): string {
  if (job.state === "running") return "Generating";
  if (job.state === "done") return "Finished";
  if (job.state === "failed") return "Failed";
  return paused ? "Paused" : "Queued";
}

interface ItemStatusBadge {
  label: string;
  tone: "running" | "queued" | "done" | "part" | "failed";
}

function statusForItem(
  itemId: string,
  jobByItem: ReadonlyMap<string, StudioJobView>,
  readingByItem: ReadonlyMap<string, Recording>,
  paused: boolean,
): ItemStatusBadge | null {
  const job = jobByItem.get(itemId);
  if (job) {
    const pct = Math.round(job.progress * 100);
    if (job.state === "running") return { label: paused ? `Paused ${pct}%` : `${pct}%`, tone: paused ? "queued" : "running" };
    if (job.state === "queued") return { label: paused ? "Paused" : "Queued", tone: "queued" };
    if (job.state === "failed") return { label: "Failed", tone: "failed" };
    if (job.state === "done") return { label: "Done", tone: "done" };
  }
  const rec = readingByItem.get(itemId);
  if (rec) {
    if (rec.status === "ready" || rec.progress >= 1) return { label: "Done", tone: "done" };
    if (rec.progress > 0) return { label: `${Math.round(rec.progress * 100)}%`, tone: "part" };
  }
  return null;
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
/** Batch audiobook studio: 3-pane desktop workspace with library list, chapter tree, and persistent pausable queue. */
export function AudioStudio(props: { initialItemId?: string | null; recordings?: readonly Recording[] }) {
  const studio = useStudio();
  const version = useTablesVersion([...LIBRARY_TABLES, ...AUDIO_TABLES]);
  const [items, setItems] = useState<LibraryItem[]>([]);
  const [filter, setFilter] = useState("");
  const [kindFilter, setKindFilter] = useState<KindFilter>("all");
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
    if (props.initialItemId) {
      initializedSelectionFor.current = null;
      setSelectedItemId(props.initialItemId);
    }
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

  const jobs = useMemo(() => studio?.jobs ?? [], [studio?.jobs]);

  const jobByItem = useMemo(() => {
    const map = new Map<string, StudioJobView>();
    for (const j of jobs) {
      if (!map.has(j.itemId)) map.set(j.itemId, j);
    }
    return map;
  }, [jobs]);

  const readingByItem = useMemo(() => {
    const map = new Map<string, Recording>();
    for (const r of props.recordings ?? []) {
      const itemId = r.items[0];
      if (r.kind === "verbatim" && itemId && !map.has(itemId)) {
        map.set(itemId, r);
      }
    }
    return map;
  }, [props.recordings]);

  const filteredItems = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return items.filter((i) => {
      if (kindFilter === "book" && i.kind !== "book") return false;
      if (kindFilter === "other" && i.kind === "book") return false;
      if (!q) return true;
      return (
        i.title.toLowerCase().includes(q) ||
        i.authors.toLowerCase().includes(q) ||
        KIND_NAMES[i.kind].toLowerCase().includes(q)
      );
    });
  }, [items, filter, kindFilter]);

  const selectedItem = useMemo(
    () => items.find((i) => i.id === selectedItemId) ?? null,
    [items, selectedItemId],
  );

  const selectItem = (itemId: string) => {
    if (itemId === selectedItemId) return;
    initializedSelectionFor.current = null;
    setActionError(null);
    setSelectedItemId(itemId);
  };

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
    () => (reading ? jobs.find((j) => j.recordingId === reading.id) ?? null : null),
    [jobs, reading],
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

  const paused = studio?.paused ?? false;
  const hasActive = jobs.some((j) => j.state === "running" || j.state === "queued");
  const hasDone = jobs.some((j) => j.state === "done");
  const bookCount = useMemo(() => items.filter((i) => i.kind === "book").length, [items]);
  const otherCount = items.length - bookCount;

  return (
    <div className="studio-workspace">
      {/* Left pane: searchable, scrollable library list */}
      <aside className="studio-pane studio-pane-library" aria-label="Library items">
        <div className="studio-pane-head">
          <h2>
            Library <span className="studio-count">{filteredItems.length}</span>
          </h2>
          <input
            type="search"
            className="studio-filter-input"
            placeholder="Filter books & papers…"
            aria-label="Filter library items"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
          />
          {bookCount > 0 && otherCount > 0 ? (
            <div className="studio-kind-filters" role="group" aria-label="Filter by kind">
              <button
                type="button"
                className={kindFilter === "all" ? "active" : undefined}
                onClick={() => setKindFilter("all")}
              >
                All ({items.length})
              </button>
              <button
                type="button"
                className={kindFilter === "book" ? "active" : undefined}
                onClick={() => setKindFilter("book")}
              >
                Books ({bookCount})
              </button>
              <button
                type="button"
                className={kindFilter === "other" ? "active" : undefined}
                onClick={() => setKindFilter("other")}
              >
                Papers &amp; posts ({otherCount})
              </button>
            </div>
          ) : null}
        </div>

        <div className="studio-pane-body">
          {items.length === 0 ? (
            <p className="muted studio-empty">
              Your library is empty. <Link to="/library">Add a book or paper</Link> first.
            </p>
          ) : filteredItems.length === 0 ? (
            <p className="muted studio-empty">No matching items.</p>
          ) : (
            <ul className="studio-library-list">
              {filteredItems.map((item) => {
                const selected = item.id === selectedItemId;
                const status = statusForItem(item.id, jobByItem, readingByItem, paused);
                const meta = [KIND_NAMES[item.kind], item.pages ? `${item.pages} pp` : null, item.authors || null]
                  .filter(Boolean)
                  .join(" · ");
                return (
                  <li key={item.id}>
                    <button
                      type="button"
                      className={selected ? "studio-lib-item selected" : "studio-lib-item"}
                      aria-current={selected ? "true" : undefined}
                      onClick={() => selectItem(item.id)}
                    >
                      <div className="studio-lib-item-top">
                        <span className="studio-lib-title">{item.title}</span>
                        {status ? (
                          <span className={`studio-lib-status studio-lib-status-${status.tone}`}>{status.label}</span>
                        ) : null}
                      </div>
                      <span className="studio-lib-meta muted">{meta}</span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </aside>

      {/* Center pane: selected book's mode + chapter tree + pinned action bar */}
      <section className="studio-pane studio-pane-editor" aria-label="Prepare a book for audio">
        {!selectedItem ? (
          <div className="studio-empty-center">
            <p className="muted">Pick a book or paper on the left to choose chapters and queue audio generation.</p>
          </div>
        ) : (
          <>
            <div className="studio-pane-head studio-editor-head">
              <div className="studio-editor-title-row">
                <div className="studio-editor-title-wrap">
                  <h2>{selectedItem.title}</h2>
                  <p className="muted studio-editor-meta">
                    {[KIND_NAMES[selectedItem.kind], selectedItem.authors || null, selectedItem.pages ? `${selectedItem.pages} pp` : null]
                      .filter(Boolean)
                      .join(" · ")}
                  </p>
                </div>
                <div className="studio-editor-links">
                  <Link to={`/library/${selectedItem.id}`} className="studio-subtle-link">
                    Open
                  </Link>
                  {reading ? (
                    <Link to={`/audio/${reading.id}`} className="studio-subtle-link">
                      Listen
                    </Link>
                  ) : null}
                </div>
              </div>

              {reading && nodes.length > 0 ? (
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
                          Speaks formulas aloud and strips PDF clutter via OpenRouter, pipelined 3 chunks ahead.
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
                          Fast pure-Rust cleanup with zero LLM calls. Best for non-math books.
                        </span>
                      </div>
                    </label>
                  </div>

                  <div className="studio-chapters-head">
                    <span className="studio-chapters-label">Chapters ({nodes.length})</span>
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
                </>
              ) : null}
            </div>

            {!reading ? (
              <div className="studio-pane-body studio-empty-center">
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
              </div>
            ) : nodes.length === 0 ? (
              <div className="studio-pane-body studio-empty-center">
                <p className="muted">No chapters were extracted from this item.</p>
              </div>
            ) : (
              <>
                <div className="studio-pane-body studio-chapter-body">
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
                </div>

                <div className="studio-footer">
                  <div className="studio-estimates muted">
                    <strong>
                      {selectionStats.selectedCount} of {nodes.length} chapters selected
                    </strong>
                    <span>
                      {selectionStats.unmadeChapters === 0
                        ? "All selected chapters are already made."
                        : `~${formatDurationRough(selectionStats.unmadeSeconds)} unmade · ~${formatModelBytes(selectionStats.estimatedBytes)} Opus · ${
                            mode === "direct"
                              ? "offline · $0"
                              : `${selectionStats.unwrittenChunks} script chunks`
                          }`}
                    </span>
                    {actionError ? <span className="ai-error">{actionError}</span> : null}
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
              </>
            )}
          </>
        )}
      </section>

      {/* Right pane: compact production queue */}
      <aside className="studio-pane studio-pane-queue" aria-label="Production queue">
        <div className="studio-pane-head">
          <div className="studio-queue-head-row">
            <h2>
              Queue {jobs.length > 0 ? <span className="studio-count">{jobs.length}</span> : null}
            </h2>
            <div className="studio-queue-controls">
              {hasActive ? (
                <button type="button" onClick={() => void setStudioPaused(!paused)}>
                  {paused ? "Resume" : "Pause"}
                </button>
              ) : null}
              {hasDone ? (
                <button type="button" onClick={() => void clearDoneStudioJobs()}>
                  Clear done
                </button>
              ) : null}
            </div>
          </div>
          <p className="muted studio-engine-line">
            {studio ? engineLabel(studio.engine) : "Loading studio…"}
            {studio?.engine === "openrouter" ? (
              <>
                {" · "}
                <Link to="/settings/ai">Enable Qwen3-TTS</Link>
              </>
            ) : null}
          </p>
        </div>

        <div className="studio-pane-body">
          {jobs.length === 0 ? (
            <p className="muted studio-empty">
              Nothing queued yet. Pick a book, select chapters, and start generating in the background.
            </p>
          ) : (
            <ol className="studio-queue-list">
              {jobs.map((job, idx) => {
                const pct = Math.round(job.progress * 100);
                const badge = jobStateLabel(job, paused);
                const isSelected = job.itemId === selectedItemId;
                return (
                  <li
                    key={job.recordingId}
                    className={`studio-job studio-job-${job.state}${isSelected ? " selected" : ""}`}
                  >
                    <div className="studio-job-top">
                      <button
                        type="button"
                        className="studio-job-title-btn"
                        title="Show this book's chapters"
                        onClick={() => selectItem(job.itemId)}
                      >
                        {job.title}
                      </button>
                      <span className={`studio-badge studio-badge-${job.state}`}>{badge}</span>
                    </div>

                    <div className="progress-bar" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}>
                      <div style={{ width: `${pct}%` }} />
                    </div>

                    <div className="studio-job-meta muted">
                      <span>
                        {job.doneChapters}/{job.totalChapters} ch · {pct}%
                      </span>
                      {job.totalSeconds > 0 ? (
                        <span>
                          {clock(job.doneSeconds)} / ~{clock(job.totalSeconds)}
                        </span>
                      ) : null}
                      <span className="studio-pill">
                        {job.mode === "direct" ? "Direct · $0" : "Script LLM"}
                      </span>
                      {job.rateRt ? <span>{job.rateRt.toFixed(1)}×</span> : null}
                      {job.state === "running" && job.etaSeconds !== null && job.etaSeconds > 2 ? (
                        <span>~{formatDurationRough(job.etaSeconds)} left</span>
                      ) : null}
                    </div>
                    {job.state === "running" && job.activeChapter ? (
                      <div className="studio-active-ch">Now: {job.activeChapter}</div>
                    ) : null}
                    {job.error ? <p className="ai-error">{job.error}</p> : null}

                    <div className="studio-job-actions">
                      <Link to={`/audio/${job.recordingId}`} className="studio-job-listen">
                        Listen
                      </Link>
                      <div className="studio-job-action-btns">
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
                  </li>
                );
              })}
            </ol>
          )}
        </div>
      </aside>
    </div>
  );
}
