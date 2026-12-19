import { barParts, madeOfAll } from "../lib/audioModel";
import type { ChapterMade } from "../lib/schemas";

// Spec: AUD-22
/**
 * How much of a recording is made, at a glance: a fragment a chapter, as
 * long as the chapter is, filled as far as it's made (very many chapters
 * share fragments). Pointing at a fragment names it.
 */
export function MadeBar(props: { chapters: readonly ChapterMade[] }) {
  const parts = barParts(props.chapters);
  if (parts.length === 0) return null;
  const all = madeOfAll(props.chapters);
  const pct = (made: number) => `${made >= 1 ? 100 : Math.min(99, Math.round(made * 100))}%`;
  return (
    <span className="made-bar" role="img" aria-label={all >= 1 ? "All recorded" : `${pct(all)} recorded`} data-many={parts.length > 24 || undefined}>
      {parts.map((p, i) => (
        <span
          key={i}
          className={p.made >= 1 ? "made-bar-part made" : "made-bar-part"}
          style={{ flexGrow: p.length }}
          title={`${p.title || "Recording"}: ${p.made >= 1 ? "recorded" : `${pct(p.made)} recorded`}`}
        >
          {p.made > 0 && p.made < 1 ? <span className="made-bar-fill" style={{ width: pct(p.made) }} /> : null}
        </span>
      ))}
    </span>
  );
}
