// Spec: BLK-8
/** Folds a block to one line, and back; folded, it can carry the block's title and a word on what's in it. */
export function CollapseToggle(props: { what: string; collapsed: boolean; onToggle: () => void; title?: string; meta?: string }) {
  const { collapsed, title, meta } = props;
  const label = `${collapsed ? "Expand" : "Collapse"} ${props.what}`;
  const titled = collapsed && title !== undefined;
  return (
    <button
      type="button"
      className={`collapse-toggle${titled ? " titled" : ""}`}
      aria-expanded={!collapsed}
      aria-label={label}
      title={label}
      onClick={props.onToggle}
    >
      <span className="collapse-chevron" aria-hidden>
        {collapsed ? "▸" : "▾"}
      </span>
      {titled ? <span className="collapse-title">{title}</span> : null}
      {titled && meta ? <span className="collapse-meta">{meta}</span> : null}
    </button>
  );
}
