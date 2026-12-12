import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useLocation } from "react-router-dom";
import { useChatSession } from "../lib/assistantRunner";
import { updateChatBlockProps } from "../lib/book";
import { findChatOwner, type ChatOwner } from "../lib/chatMigration";
import { chatRefsToBlockRefs, collectChatRefs } from "../lib/chatModel";
import {
  closeChatPane,
  resetDesiredChatPaneWidth,
  setDesiredChatPaneWidth,
  updateChatPaneRefs,
  type OpenChatPane,
} from "../lib/chatPane";
import { NEW_CHAT_TITLE } from "../lib/chats";
import { LAYOUT, type LayoutState } from "../lib/layout";
import { useTablesVersion } from "../lib/live";
import { pagePath } from "../lib/navigation";
import { usePageIndex } from "../lib/pageIndex";
import type { ChatRef } from "../lib/schemas";
import { ChatView } from "./ChatView";
import "./Chat.css";

// Spec: CHAT-2, CHAT-3, CHAT-9
/**
 * Resizable side-by-side chat pane shown beside `<main>` when the author
 * expands a chat block. Its width and mode (`side` vs `overlay`) come strictly
 * from `lib/layout.ts` so `<main>` is never squeezed below its minimum budget.
 */
export function ChatSidePane(props: { pane: OpenChatPane; layout: LayoutState }) {
  const { pane, layout } = props;
  const location = useLocation();
  const session = useChatSession(pane.chatId);
  const blocksVersion = useTablesVersion(["blocks"]);
  const [owner, setOwner] = useState<ChatOwner | null>(null);
  const draggingRef = useRef<{ startX: number; startWidth: number } | null>(null);

  useEffect(() => {
    let live = true;
    void findChatOwner(pane.chatId).then((found) => {
      if (live) setOwner(found);
    });
    return () => {
      live = false;
    };
  }, [pane.chatId, blocksVersion]);

  const pageIndex = usePageIndex();
  const pageId = owner?.pageId ?? pane.pageId;
  const blockId = owner?.blockId ?? pane.blockId;
  const pageTitle = (pageId ? pageIndex.titles.get(pageId) : undefined) ?? owner?.pageTitle ?? "Note";
  const initialRefs = collectChatRefs([...pane.refs, ...(owner?.refs ?? [])], []);
  const title = session.title && session.title !== NEW_CHAT_TITLE ? session.title : "Chat";
  const onOwningPage = pageId !== null && location.pathname === `/page/${pageId}`;

  const fullHref = pageId
    ? blockId
      ? `/chats/${pane.chatId}?page=${encodeURIComponent(pageId)}&block=${encodeURIComponent(blockId)}`
      : `/chats/${pane.chatId}?page=${encodeURIComponent(pageId)}`
    : `/chats/${pane.chatId}`;

  const handleRefsChange = useCallback(
    (refs: ChatRef[]) => {
      updateChatPaneRefs(pane.chatId, refs);
      if (blockId) {
        void updateChatBlockProps(blockId, { refs: chatRefsToBlockRefs(refs) });
      }
    },
    [pane.chatId, blockId],
  );

  const onResizeStart = (e: React.PointerEvent<HTMLDivElement>) => {
    if (layout.chatPaneMode !== "side") return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    draggingRef.current = { startX: e.clientX, startWidth: layout.chatPaneWidth };
  };

  const onResizeMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = draggingRef.current;
    if (!drag) return;
    const raw = drag.startWidth + (drag.startX - e.clientX);
    const clamped = Math.max(LAYOUT.chatPaneMin, Math.min(layout.chatPaneMaxWidth, raw));
    setDesiredChatPaneWidth(clamped, false);
  };

  const onResizeEnd = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current) return;
    draggingRef.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    setDesiredChatPaneWidth(layout.chatPaneWidth, true);
  };

  return (
    <aside
      className="chat-side-pane"
      aria-label="Chat side by side"
      style={layout.chatPaneMode === "side" ? { width: `${layout.chatPaneWidth}px` } : undefined}
    >
      <div
        className="chat-side-resize"
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize chat pane"
        title="Drag to resize (double-click to reset)"
        onPointerDown={onResizeStart}
        onPointerMove={onResizeMove}
        onPointerUp={onResizeEnd}
        onPointerCancel={onResizeEnd}
        onDoubleClick={resetDesiredChatPaneWidth}
      />
      <div className="chat-side-head">
        <div className="chat-side-heading">
          <span className="chat-side-title" title={title}>
            {title}
          </span>
          {pageId && !onOwningPage ? (
            <Link to={pagePath(pageId, blockId)} className="chat-side-origin" title={`Back to ${pageTitle}`}>
              from {pageTitle}
            </Link>
          ) : null}
        </div>
        <div className="chat-block-actions">
          <Link to={fullHref} className="chat-block-btn" title="Open full screen" onClick={() => closeChatPane()}>
            Full screen ↗
          </Link>
          <button
            type="button"
            className="chat-block-btn chat-side-close"
            aria-label="Close side-by-side chat"
            title="Return inline"
            onClick={() => closeChatPane()}
          >
            ×
          </button>
        </div>
      </div>
      <ChatView
        key={pane.chatId}
        chatId={pane.chatId}
        pageId={pageId}
        pageTitle={pageTitle}
        initialRefs={initialRefs}
        fullScreen
        onOwningPage={onOwningPage}
        onRefsChange={handleRefsChange}
      />
    </aside>
  );
}
