// ---------------------------------------------------------------------------
// Shared LaTeX command autocomplete hook and floating popover for both
// display math blocks (MathBlock.tsx) and inline math (blocks/inline/math.tsx).
// ---------------------------------------------------------------------------

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import {
  applyLatexCompletion,
  extractLatexQuery,
  matchLatexCommands,
  renderLatexPreview,
  type LatexCommand,
} from "../lib/latexCompletions";

const MENU_WIDTH = 280;
const ESTIMATED_MENU_HEIGHT = 272;
const VIEWPORT_MARGIN = 8;

export function useLatexAutocomplete(opts: {
  text: string;
  inputRef: RefObject<HTMLInputElement | HTMLTextAreaElement | null>;
  onApply: (nextText: string, nextCaret: number) => void;
}) {
  const { text, inputRef, onApply } = opts;
  const [caret, setCaret] = useState(0);
  const [activeIndex, setActiveIndex] = useState(0);
  const [dismissedKey, setDismissedKey] = useState<string | null>(null);

  const query = useMemo(() => extractLatexQuery(text, caret), [text, caret]);
  const matches = useMemo(() => (query ? matchLatexCommands(query.query) : []), [query]);
  const queryKey = query ? `${query.start}:${query.query}` : null;
  const open = Boolean(query && matches.length > 0 && dismissedKey !== queryKey);

  // Reset active highlight whenever the query changes.
  useEffect(() => {
    setActiveIndex(0);
  }, [queryKey]);

  const syncCaret = useCallback((override?: number) => {
    if (typeof override === "number") {
      setCaret(override);
      return;
    }
    const el = inputRef.current;
    if (el && typeof el.selectionStart === "number") {
      setCaret(el.selectionStart);
    }
  }, [inputRef]);

  const selectItem = useCallback(
    (item: LatexCommand) => {
      if (!query) return;
      const result = applyLatexCompletion(text, query, item);
      setDismissedKey(null);
      setCaret(result.caret);
      onApply(result.text, result.caret);
      requestAnimationFrame(() => {
        const el = inputRef.current;
        if (!el) return;
        el.focus();
        el.setSelectionRange(result.caret, result.caret);
      });
    },
    [inputRef, onApply, query, text],
  );

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>): boolean => {
      if (!open || !query) return false;
      const safeIndex = Math.min(activeIndex, matches.length - 1);

      if (e.key === "ArrowDown") {
        e.preventDefault();
        setActiveIndex((safeIndex + 1) % matches.length);
        return true;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setActiveIndex((safeIndex - 1 + matches.length) % matches.length);
        return true;
      }
      if ((e.key === "Tab" || e.key === "Enter") && !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey) {
        const picked = matches[safeIndex];
        if (!picked) return false;
        e.preventDefault();
        selectItem(picked);
        return true;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setDismissedKey(queryKey);
        return true;
      }
      return false;
    },
    [activeIndex, matches, open, query, queryKey, selectItem],
  );

  return {
    open,
    matches,
    activeIndex: Math.min(activeIndex, Math.max(0, matches.length - 1)),
    setActiveIndex,
    syncCaret,
    selectItem,
    handleKeyDown,
  };
}

export function LatexAutocompleteMenu(props: {
  open: boolean;
  anchorRef: RefObject<HTMLElement | null>;
  matches: readonly LatexCommand[];
  activeIndex: number;
  onHover: (index: number) => void;
  onSelect: (item: LatexCommand) => void;
}) {
  const { open, anchorRef, matches, activeIndex, onHover, onSelect } = props;
  const listRef = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState<{ left: number; top?: number; bottom?: number } | null>(null);

  useLayoutEffect(() => {
    if (!open) {
      setPos(null);
      return;
    }
    const update = () => {
      const el = anchorRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const left = Math.max(VIEWPORT_MARGIN, Math.min(rect.left, vw - MENU_WIDTH - VIEWPORT_MARGIN));
      const spaceBelow = vh - rect.bottom - VIEWPORT_MARGIN;
      const spaceAbove = rect.top - VIEWPORT_MARGIN;
      if (spaceBelow < ESTIMATED_MENU_HEIGHT && spaceAbove > spaceBelow) {
        setPos({ left, bottom: vh - rect.top + 6 });
      } else {
        setPos({ left, top: rect.bottom + 6 });
      }
    };
    update();
    window.addEventListener("scroll", update, true);
    window.addEventListener("resize", update);
    return () => {
      window.removeEventListener("scroll", update, true);
      window.removeEventListener("resize", update);
    };
  }, [open, anchorRef, matches.length]);

  useEffect(() => {
    if (!open) return;
    const activeEl = listRef.current?.querySelector<HTMLElement>("[data-active='true']");
    activeEl?.scrollIntoView({ block: "nearest" });
  }, [open, activeIndex]);

  if (!open || !pos || typeof document === "undefined") return null;

  return createPortal(
    <div
      className="latex-ac"
      role="listbox"
      aria-label="LaTeX command suggestions"
      style={{
        left: `${pos.left}px`,
        ...(pos.top !== undefined ? { top: `${pos.top}px` } : {}),
        ...(pos.bottom !== undefined ? { bottom: `${pos.bottom}px` } : {}),
      }}
      onMouseDown={(e) => e.preventDefault()}
    >
      <div className="latex-ac-list" ref={listRef}>
        {matches.map((item, idx) => {
          const active = idx === activeIndex;
          return (
            <button
              key={`${item.cmd}-${item.label}`}
              type="button"
              role="option"
              aria-selected={active}
              data-active={active ? "true" : undefined}
              className={active ? "latex-ac-item active" : "latex-ac-item"}
              onMouseEnter={() => onHover(idx)}
              onMouseDown={(e) => {
                e.preventDefault();
                onSelect(item);
              }}
            >
              <span
                className="latex-ac-preview"
                aria-hidden="true"
                dangerouslySetInnerHTML={{ __html: renderLatexPreview(item) }}
              />
              <span className="latex-ac-cmd">{item.cmd}</span>
              <span className="latex-ac-label">{item.label}</span>
            </button>
          );
        })}
      </div>
      <div className="latex-ac-hint">
        <span>
          <kbd>↑</kbd>
          <kbd>↓</kbd> navigate
        </span>
        <span>
          <kbd>Tab</kbd> / <kbd>↵</kbd> insert
        </span>
        <span>
          <kbd>Esc</kbd> dismiss
        </span>
      </div>
    </div>,
    document.body,
  );
}
