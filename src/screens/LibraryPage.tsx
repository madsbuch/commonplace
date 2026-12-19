import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { useQueryParam } from "../lib/address";
import { listInstitutions, listPeople, PEOPLE_TABLES, type Counted } from "../lib/people";
import { CountedList } from "./PersonPage";
import { isKind, KIND_NAMES, LIBRARY_TABLES, listItems, sizeText, type Kind, type LibraryItem } from "../lib/library";
import { importLibraryAddress, importLibraryFiles } from "../lib/libraryImport";
import { addressActionLabel, classifyLibraryAddress, LIBRARY_FILE_ACCEPT } from "../lib/libraryImportModel";
import { searchLibraryHybrid, SEARCH_TABLES } from "../lib/librarySearch";
import { itemHitUrl, splitHighlight, type LibrarySearchMatch } from "../lib/searchModel";
import { useTablesVersion } from "../lib/live";
import { nextShare, onShares } from "../lib/share";
import { hostOf } from "../lib/webModel";
import { messageOf } from "../lib/diagnostics";
import { SummarizeDialog } from "../components/SummarizeDialog";
import { MadeBar } from "../components/MadeBar";
import { AUDIO_TABLES, readingId, recordingsMade } from "../lib/audio";
import type { ChapterMade } from "../lib/schemas";
import { summaryRecordingId } from "../lib/summaryHtml";

type Filter = "all" | Kind;
type Tab = "items" | "people" | "institutions";

// Spec: PPL-3, PPL-4
/** Everyone, or every institution, in the library, searchable. */
function Browse(props: { tab: "people" | "institutions"; query: string }) {
  const version = useTablesVersion(PEOPLE_TABLES);
  const [rows, setRows] = useState<Counted[] | null>(null);
  useEffect(() => {
    let live = true;
    void (props.tab === "people" ? listPeople() : listInstitutions()).then((r) => {
      if (live) setRows(r);
    });
    return () => {
      live = false;
    };
  }, [props.tab, version]);
  const q = props.query.trim().toLowerCase();
  const shown = (rows ?? []).filter((r) => q === "" || r.name.toLowerCase().includes(q));
  return (
    <CountedList
      rows={shown}
      to={(id) => (props.tab === "people" ? `/library/people/${id}` : `/library/institutions/${id}`)}
      empty={rows === null ? "" : props.tab === "people" ? "No authors yet." : "No institutions yet."}
    />
  );
}

// Spec: SRCH-2
/** Renders a search hit's excerpt with highlighted matches and location badge. */
function HitExcerpt(props: { match: LibrarySearchMatch }) {
  const { match } = props;
  const parts = splitHighlight(match.snippet);
  const badge =
    match.label || (match.via === "semantic" && !match.loc ? "Related" : "");
  if (parts.length === 0 && !badge) return null;
  return (
    <span className="library-hit">
      {badge ? (
        <span className={match.via === "semantic" ? "library-hit-loc semantic" : "library-hit-loc"}>
          {badge}
          {match.via === "semantic" && match.label ? " · meaning" : ""}
        </span>
      ) : null}
      {parts.map((part, idx) =>
        part.hit ? (
          <mark key={idx}>{part.text}</mark>
        ) : (
          <span key={idx}>{part.text}</span>
        ),
      )}
    </span>
  );
}

// Spec: AUD-22
/** Each item's reading (an AI Summary's own recording), as its bar shows it: item id → its chapters. */
function useReadingsMade(items: readonly LibraryItem[] | null): ReadonlyMap<string, ChapterMade[]> {
  const version = useTablesVersion(AUDIO_TABLES);
  const [made, setMade] = useState<ReadonlyMap<string, ChapterMade[]>>(new Map());
  useEffect(() => {
    if (!items || items.length === 0) return;
    let live = true;
    void Promise.all([
      recordingsMade(),
      Promise.all(items.map(async (i): Promise<[string, string]> => [i.id, summaryRecordingId(i) ?? (await readingId(i.id))])),
    ]).then(([byRecording, readings]) => {
      if (!live) return;
      const out = new Map<string, ChapterMade[]>();
      for (const [itemId, recId] of readings) {
        const chapters = byRecording.get(recId);
        if (chapters && chapters.length > 0) out.set(itemId, chapters);
      }
      setMade(out);
    });
    return () => {
      live = false;
    };
  }, [items, version]);
  return made;
}

// Spec: LIB-1, LIB-2, LIB-36, LIB-41, SRCH-1, SRCH-2, SRCH-4
/** The papers, books, posts and threads: full-text and semantic search, filter by kind, and compressed Add menu. */
export default function LibraryPage() {
  const version = useTablesVersion([...LIBRARY_TABLES, ...SEARCH_TABLES]);
  const navigate = useNavigate();
  const [items, setItems] = useState<LibraryItem[] | null>(null);
  // Spec: APP-10
  // The tab, the search and the kind are the address's (`?tab=…&q=…&kind=…`).
  const [tabParam, setTab] = useQueryParam("tab");
  const tab: Tab = tabParam === "people" || tabParam === "institutions" ? tabParam : "items";
  const [queryParam, setQuery] = useQueryParam("q");
  const query = queryParam ?? "";
  const [kindParam, setKind] = useQueryParam("kind");
  const filter: Filter = isKind(kindParam) ? kindParam : "all";
  const [busy, setBusy] = useState<string | null>(null);
  const [problems, setProblems] = useState<string[]>([]);
  const [dragging, setDragging] = useState(false);
  const [addOpen, setAddOpen] = useState(false);
  const [summarizing, setSummarizing] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const addBoxRef = useRef<HTMLDivElement>(null);
  const addressRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    let live = true;
    void listItems().then((list) => {
      if (live) setItems(list);
    });
    return () => {
      live = false;
    };
  }, [version]);
  const readingsMade = useReadingsMade(items);

  // Spec: LIB-36
  // Close the compressed Add popover on outside click or Escape.
  useEffect(() => {
    if (!addOpen) return;
    addressRef.current?.focus();
    const onDown = (e: MouseEvent) => {
      if (addBoxRef.current && e.target instanceof Node && !addBoxRef.current.contains(e.target)) {
        setAddOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setAddOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [addOpen]);

  // Spec: SRCH-1, SRCH-2, SRCH-4
  // When searching items, query FTS5 immediately and fuse desktop semantic hits.
  const [searchMatches, setSearchMatches] = useState<LibrarySearchMatch[] | null>(null);
  const [searching, setSearching] = useState(false);
  const trimmedQuery = query.trim();

  useEffect(() => {
    if (tab !== "items" || trimmedQuery === "") {
      setSearchMatches(null);
      setSearching(false);
      return;
    }
    let cancelled = false;
    setSearching(true);
    const timer = setTimeout(() => {
      void searchLibraryHybrid(trimmedQuery, {
        kind: filter,
        limit: 50,
        onFts: (ftsOnly) => {
          if (!cancelled) setSearchMatches(ftsOnly);
        },
        isCancelled: () => cancelled,
      })
        .then((res) => {
          if (!cancelled) {
            setSearchMatches(res.matches);
            setSearching(false);
          }
        })
        .catch(() => {
          if (!cancelled) {
            setSearchMatches(null);
            setSearching(false);
          }
        });
    }, 80);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [tab, trimmedQuery, filter, version]);

  const byId = useMemo(() => new Map((items ?? []).map((i) => [i.id, i])), [items]);

  const shownRows = useMemo((): { item: LibraryItem; match: LibrarySearchMatch | null }[] => {
    const list = items ?? [];
    if (trimmedQuery === "") {
      return list
        .filter((i) => filter === "all" || i.kind === filter)
        .map((item) => ({ item, match: null }));
    }
    if (searchMatches !== null && searchMatches.length > 0) {
      const out: { item: LibraryItem; match: LibrarySearchMatch }[] = [];
      for (const m of searchMatches) {
        const item = byId.get(m.itemId);
        if (item && (filter === "all" || item.kind === filter)) {
          out.push({ item, match: m });
        }
      }
      return out;
    }
    // While an initial FTS query is still returning, or for mid-word/punctuation substrings FTS doesn't tokenize,
    // fall back to instant metadata substring filtering.
    const q = trimmedQuery.toLowerCase();
    return list
      .filter((i) => (filter === "all" || i.kind === filter) && `${i.title} ${i.authors} ${i.year ?? ""}`.toLowerCase().includes(q))
      .map((item) => ({ item, match: null }));
  }, [items, byId, trimmedQuery, filter, searchMatches]);

  // Spec: LIB-23, LIB-28, LIB-31
  // An arXiv number (or arXiv address) adds the paper; a Hacker News address, the thread; any other web address, the post there.
  const [addressInput, setAddressInput] = useState("");
  const classifiedAddress = classifyLibraryAddress(addressInput);
  const fromAddress = async (rawInput: string) => {
    setProblems([]);
    try {
      const { itemId, comment } = await importLibraryAddress(rawInput, setBusy);
      setAddressInput("");
      setAddOpen(false);
      void navigate(`/library/${itemId}${comment ? `#c${comment}` : ""}`);
    } catch (e) {
      setProblems([messageOf(e)]);
      setAddOpen(true);
    } finally {
      setBusy(null);
    }
  };

  const add = async (files: File[], known: string[] = []) => {
    const { itemIds, problems: issues } = await importLibraryFiles(files, setBusy, known);
    setBusy(null);
    setProblems(issues);
    const last = itemIds[itemIds.length - 1] ?? null;
    if (files.length === 1 && last) {
      setAddOpen(false);
      void navigate(`/library/${last}`);
    }
  };

  // Spec: LIB-30
  // What another app shared is added here, one share at a time, as if typed in the field or uploaded.
  const adding = useRef(false);
  const addShared = useRef<() => Promise<void>>(async () => undefined);
  addShared.current = async () => {
    if (adding.current) return;
    adding.current = true;
    try {
      for (let share = nextShare(); share; share = nextShare()) {
        if (share.kind === "files") {
          await add(share.files, share.problems);
          continue;
        }
        setAddressInput(share.address ?? share.text);
        if (share.address) await fromAddress(share.address);
        else {
          setAddOpen(true);
          setProblems(["What was shared has no web address or arXiv number in it."]);
        }
      }
    } finally {
      adding.current = false;
    }
  };
  useEffect(() => {
    void addShared.current();
    return onShares(() => void addShared.current());
  }, []);

  return (
    <div
      className={dragging ? "screen library-screen dropping" : "screen library-screen"}
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes("Files")) {
          e.preventDefault();
          setDragging(true);
        }
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) setDragging(false);
      }}
      onDrop={(e) => {
        if (!e.dataTransfer.types.includes("Files")) return;
        e.preventDefault();
        setDragging(false);
        void add([...e.dataTransfer.files]);
      }}
    >
      <div className="library-head">
        <h1>Library</h1>
        {/* Spec: LIB-36 — compressed Add control hiding URL/arXiv/HN input and file picker behind a second click. */}
        <div className="library-add" ref={addBoxRef}>
          <button
            type="button"
            className="button-primary library-add-toggle"
            aria-label="Add to library"
            aria-expanded={addOpen}
            aria-haspopup="dialog"
            disabled={busy !== null}
            onClick={() => setAddOpen((o) => !o)}
          >
            + Add <span className="library-add-caret" aria-hidden>{addOpen ? "▴" : "▾"}</span>
          </button>
          {addOpen ? (
            <div className="library-add-panel" role="dialog" aria-label="Add to library">
              {/* Spec: LIB-23, LIB-28, LIB-31 */}
              <form
                className="arxiv-form"
                onSubmit={(e) => {
                  e.preventDefault();
                  void fromAddress(addressInput);
                }}
              >
                <input
                  ref={addressRef}
                  value={addressInput}
                  onChange={(e) => setAddressInput(e.target.value)}
                  placeholder="arXiv number or web address"
                  aria-label="arXiv number or web address"
                  inputMode="url"
                  autoCapitalize="off"
                  autoCorrect="off"
                  spellCheck={false}
                  disabled={busy !== null}
                />
                <button type="submit" disabled={busy !== null || classifiedAddress === null}>
                  {addressActionLabel(classifiedAddress)}
                </button>
              </form>
              <div className="library-add-divider" aria-hidden>
                <span>or</span>
              </div>
              <div className="library-add-actions">
                <button
                  type="button"
                  className="library-add-file"
                  disabled={busy !== null}
                  onClick={() => {
                    setAddOpen(false);
                    input.current?.click();
                  }}
                >
                  Add PDF, EPUB or HTML file…
                </button>
                <button
                  type="button"
                  className="library-add-file"
                  disabled={busy !== null}
                  onClick={() => {
                    setAddOpen(false);
                    setSummarizing(true);
                  }}
                >
                  Summarize papers…
                </button>
              </div>
              <p className="library-add-hint muted">Or drop files anywhere on this screen.</p>
            </div>
          ) : null}
        </div>
        <input
          ref={input}
          type="file"
          accept={LIBRARY_FILE_ACCEPT}
          multiple
          hidden
          onChange={(e) => {
            const files = [...(e.target.files ?? [])];
            e.target.value = "";
            void add(files);
          }}
        />
      </div>
      {busy ? <p className="muted">{busy}</p> : null}
      {problems.map((p) => (
        <p key={p} className="library-problem">
          {p}
        </p>
      ))}
      <div className="library-controls">
        <div className="segmented library-tabs" role="tablist">
          {(["items", "people", "institutions"] as const).map((k) => (
            <button key={k} type="button" role="tab" aria-selected={tab === k} onClick={() => setTab(k === "items" ? null : k)}>
              {k === "items" ? "Items" : k === "people" ? "People" : "Institutions"}
            </button>
          ))}
        </div>
        <div className="library-filters">
          <input
            className="library-search"
            placeholder={tab === "items" ? "Search library…" : tab === "people" ? "Search people" : "Search institutions"}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          {tab === "items" ? (
            <div className="segmented" role="tablist">
              {(["all", "paper", "book", "post", "thread", "summary"] as const).map((f) => (
                <button key={f} type="button" role="tab" aria-selected={filter === f} onClick={() => setKind(f === "all" ? null : f)}>
                  {f === "all" ? "All" : f === "summary" ? "AI Summaries" : `${KIND_NAMES[f]}s`}
                </button>
              ))}
            </div>
          ) : null}
        </div>
      </div>
      {tab !== "items" ? (
        <Browse tab={tab} query={query} />
      ) : (
        <>
          {items && items.length === 0 ? (
            <p className="muted library-empty">Nothing here yet. Use Add above, or drop a PDF, EPUB or HTML file here.</p>
          ) : trimmedQuery !== "" && !searching && shownRows.length === 0 ? (
            <p className="muted library-empty">No matching items.</p>
          ) : null}
          <ul className="library-list">
            {shownRows.map(({ item: i, match }) => (
              <li key={i.id}>
                <Link to={match ? itemHitUrl(i.id, match.loc) : `/library/${i.id}`} className="library-row">
                  <span className="library-title">{i.title}</span>
                  {/* Spec: LIB-41 */}
                  {/* One line of its text (a search's excerpt says more, in its place); its authors are on its own screen. */}
                  {!match && i.teaser ? <span className="library-teaser">{i.teaser}</span> : null}
                  <span className="library-meta muted">
                    {[
                      KIND_NAMES[i.kind],
                      i.pages ? `${i.pages} pages` : null,
                      i.kind === "summary"
                        ? null
                        : i.kind === "post" || i.kind === "thread"
                          ? hostOf(i.filename)
                          : sizeText(i.fileSize),
                    ]
                      .filter((x) => x !== null && x !== "")
                      .join(" · ")}
                  </span>
                  {match ? <HitExcerpt match={match} /> : null}
                  {/* Spec: AUD-22 */}
                  {readingsMade.has(i.id) ? <MadeBar chapters={readingsMade.get(i.id) ?? []} /> : null}
                </Link>
              </li>
            ))}
          </ul>
        </>
      )}
      {summarizing ? <SummarizeDialog onClose={() => setSummarizing(false)} /> : null}
    </div>
  );
}
