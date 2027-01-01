// Spec: BLK-11
import { useEffect, useRef, type MouseEvent as ReactMouseEvent } from "react";
import { ChatIcon, SubpageIcon } from "./Icons";

export interface RevisitPopoverAnchor {
  from: number;
  to: number;
  phrase: string;
  editorBlockId: string | null;
  rect: { left: number; top: number; bottom: number; width: number };
}

export interface RevisitPopoverProps {
  anchor: RevisitPopoverAnchor;
  existingPage: { pageId: string; title: string } | null;
  onTurnIntoPage: (e: ReactMouseEvent<HTMLButtonElement>) => void;
  onAskAi: () => void;
  onClear: () => void;
  onClose: () => void;
}

/**
 * Compact floating action bar shown when clicking a `??…??` revisit-marked
 * phrase: turn it into (or link to) a page, ask the assistant on the page, or
 * clear the mark once processed.
 */
export function RevisitPopover(props: RevisitPopoverProps) {
  const { anchor, existingPage, onTurnIntoPage, onAskAi, onClear, onClose } = props;
  const popRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
      }
    };
    const onPointerDown = (e: PointerEvent) => {
      if (popRef.current && e.target instanceof Node && popRef.current.contains(e.target)) return;
      onClose();
    };
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("pointerdown", onPointerDown, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("pointerdown", onPointerDown, true);
    };
  }, [onClose]);

  const vw = typeof window !== "undefined" ? window.innerWidth : 1280;
  const vh = typeof window !== "undefined" ? window.innerHeight : 800;
  const placeAbove = anchor.rect.bottom + 54 > vh && anchor.rect.top > 60;
  const top = placeAbove ? Math.max(8, anchor.rect.top - 42) : anchor.rect.bottom + 6;
  const centerX = anchor.rect.left + anchor.rect.width / 2;
  const left = Math.max(12, Math.min(vw - 320, Math.round(centerX - 140)));

  return (
    <div
      ref={popRef}
      className="revisit-popover"
      role="toolbar"
      aria-label={`Process "${anchor.phrase}"`}
      style={{ top: `${Math.round(top)}px`, left: `${left}px` }}
    >
      <button
        type="button"
        className="revisit-popover-btn primary"
        title={
          existingPage
            ? `Replace mark with a link to "${existingPage.title}" (Ctrl+click to open in background tab)`
            : "Create a linked subpage and replace this mark (Ctrl+click to open in background tab)"
        }
        onMouseDown={(e) => {
          if (e.button === 1) e.preventDefault();
        }}
        onClick={onTurnIntoPage}
        onAuxClick={(e) => {
          if (e.button === 1) {
            e.preventDefault();
            onTurnIntoPage(e);
          }
        }}
      >
        <SubpageIcon />
        <span>{existingPage ? `Link "${existingPage.title}"` : "Turn into page"}</span>
      </button>
      <button
        type="button"
        className="revisit-popover-btn"
        title={`Ask the assistant about "${anchor.phrase}"`}
        onClick={onAskAi}
      >
        <ChatIcon />
        <span>Ask AI</span>
      </button>
      <button
        type="button"
        className="revisit-popover-btn quiet"
        title="Remove revisit mark and keep the text"
        onClick={onClear}
      >
        Clear mark
      </button>
    </div>
  );
}
