import { useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import { recordSummary } from "../lib/audio";
import { SUMMARY_MINUTES } from "../lib/audioModel";
import { useNotedProblem } from "../lib/diagnostics";
import { listItems, type LibraryItem } from "../lib/library";

// Spec: AUD-4
/** Dialog for generating a new AI Summary from one or more library works. */
export function SummarizeDialog(props: { onClose: () => void }) {
  const navigate = useNavigate();
  const [items, setItems] = useState<LibraryItem[]>([]);
  const [chosen, setChosen] = useState<string[]>([]);
  const [minutes, setMinutes] = useState<number>(SUMMARY_MINUTES[1]);
  const [query, setQuery] = useState("");
  // Spec: DIAG-1
  const [problem, setProblem] = useNotedProblem("audio");
  useEffect(() => {
    // Primary works only: threads are comments and summaries already synthesize primary works.
    void listItems().then((all) => setItems(all.filter((i) => i.kind !== "thread" && i.kind !== "summary")));
  }, []);
  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return items.filter((i) => q === "" || `${i.title} ${i.authors}`.toLowerCase().includes(q));
  }, [items, query]);
  return (
    <div className="dialog-backdrop" onClick={props.onClose}>
      <div className="dialog summarize-dialog" role="dialog" aria-label="Summarize papers" onClick={(e) => e.stopPropagation()}>
        <h2>Summarize papers</h2>
        <input className="library-search" placeholder="Search the library" value={query} onChange={(e) => setQuery(e.target.value)} />
        <ul className="summarize-items">
          {shown.map((i) => (
            <li key={i.id}>
              <label>
                <input
                  type="checkbox"
                  checked={chosen.includes(i.id)}
                  onChange={(e) => setChosen((c) => (e.target.checked ? [...c, i.id] : c.filter((x) => x !== i.id)))}
                />
                <span>{i.title}</span>
              </label>
            </li>
          ))}
        </ul>
        <div className="segmented" role="radiogroup" aria-label="Length">
          {SUMMARY_MINUTES.map((m) => (
            <button key={m} type="button" role="radio" aria-checked={minutes === m} onClick={() => setMinutes(m)}>
              {m} min
            </button>
          ))}
        </div>
        {problem ? <p className="ai-error">{problem}</p> : null}
        <div className="dialog-actions">
          <button type="button" onClick={props.onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="button-primary"
            disabled={chosen.length === 0}
            onClick={() =>
              void recordSummary(chosen, minutes)
                .then((id) => navigate(`/audio/${id}`))
                .catch((e: unknown) => setProblem(e instanceof Error ? e.message : String(e)))
            }
          >
            Create AI summary
          </button>
        </div>
      </div>
    </div>
  );
}
