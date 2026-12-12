import { Link } from "react-router-dom";
import { chunksOf } from "../lib/audioModel";
import type { Provenance, Recording } from "../lib/schemas";

// Spec: AUD-16
/** Collapsible provenance card for an AI Summary: source works, models, prompt, and date. */
export function SummaryProvenance(props: {
  rec: Recording;
  provenance: Provenance;
  showScript?: boolean;
}) {
  const p = props.provenance;
  return (
    <details className="recording-provenance">
      <summary>Where it came from</summary>
      <ul>
        {p.sources.map((s) => (
          <li key={s.itemId}>
            <Link to={`/library/${s.itemId}`}>{s.title}</Link>
            {s.year ? ` (${s.year})` : ""}: {s.text === "html" ? "its HTML version" : "its PDF"}, {s.characters.toLocaleString("en")} characters read
          </li>
        ))}
        <li>
          Written by {p.scriptModel}
          {p.minutes ? `, about ${p.minutes} minutes long` : ""}
        </li>
        <li>
          Read by {p.voice} ({p.speechModel})
        </li>
        <li>Made {new Date(p.made).toLocaleString()}</li>
      </ul>
      <details>
        <summary>What the script model was told</summary>
        <pre className="recording-instructions">{p.instructions}</pre>
      </details>
      {props.showScript ? (
        <details>
          <summary>The script</summary>
          {(props.rec.script?.chapters ?? []).map((c, i) => (
            <section key={i} className="recording-script">
              <h3>{c.title}</h3>
              {chunksOf(c).flatMap((k, j) => (k.passages ?? []).map((text, n) => <p key={`${j}.${n}`}>{text}</p>))}
            </section>
          ))}
        </details>
      ) : null}
    </details>
  );
}
