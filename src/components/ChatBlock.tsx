import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { dbId } from "../blocks/ids";
import { useChatSession } from "../lib/assistantRunner";
import { blockRefsToChatRefs, collectChatRefs, encodeBlockRefs } from "../lib/chatModel";
import { canSplitChatNow, closeChatPane, openChatPane, useAppLayout, useOpenChatPane } from "../lib/chatPane";
import { createChat, NEW_CHAT_TITLE } from "../lib/chats";
import { flushOpenEditor } from "../lib/editorBridge";
import { go } from "../lib/navigation";
import { CurrentPageIdContext } from "../lib/pageContext";
import { parseBlockRefsJson, type ChatRef } from "../lib/schemas";
import { ChatView } from "./ChatView";
import "./Chat.css";

export interface ChatBlockProps {
  editorBlockId: string;
  chatId: string;
  collapsed: boolean;
  refsJson: string;
  editable: boolean;
  onChange: (patch: { chatId?: string; collapsed?: boolean; refs?: string }) => void;
}

// Spec: CHAT-1, CHAT-2, CHAT-3, CHAT-9
/** A collapsible, expandable assistant chat block embedded inside a note page. */
export function ChatBlock(props: ChatBlockProps) {
  const { editorBlockId, chatId, collapsed, refsJson, editable, onChange } = props;
  const pageId = useContext(CurrentPageIdContext);
  const blockId = dbId(editorBlockId);
  const creatingRef = useRef(false);
  const [readOnlyCollapsed, setReadOnlyCollapsed] = useState(collapsed);
  const isCollapsed = editable ? collapsed : readOnlyCollapsed;
  const openPane = useOpenChatPane();
  const wide = useAppLayout().canSplitChat;
  const isSideBySide = Boolean(chatId) && openPane?.chatId === chatId;

  // Ensure a chat block always has a backing row in `chats` (e.g. if pasted or created empty).
  useEffect(() => {
    if (chatId || !editable || creatingRef.current) return;
    creatingRef.current = true;
    void createChat()
      .then((id) => onChange({ chatId: id }))
      .finally(() => {
        creatingRef.current = false;
      });
  }, [chatId, editable, onChange]);

  const initialRefs = useMemo(() => blockRefsToChatRefs(parseBlockRefsJson(refsJson)), [refsJson]);
  const session = useChatSession(chatId || null);

  const userTurns = useMemo(
    () => session.messages.filter((m) => m.role === "user" && m.attachment === undefined).length,
    [session.messages],
  );
  const allRefs = useMemo(() => collectChatRefs(initialRefs, session.messages), [initialRefs, session.messages]);
  const linkedCount = allRefs.length;

  const heading = session.title && session.title !== NEW_CHAT_TITLE ? session.title : "Chat";
  const statusMeta =
    session.status === "running"
      ? "Answering…"
      : session.status === "elsewhere"
        ? "Answering elsewhere…"
        : userTurns > 0
          ? `${userTurns} ${userTurns === 1 ? "turn" : "turns"}${linkedCount > 0 ? ` · ${linkedCount} linked` : ""}`
          : linkedCount > 0
            ? `${linkedCount} linked`
            : "";

  const toggleCollapsed = () => {
    if (editable) onChange({ collapsed: !collapsed });
    else setReadOnlyCollapsed((v) => !v);
  };

  const handleRefsChange = useCallback(
    (refs: ChatRef[]) => {
      if (!editable) return;
      const encoded = encodeBlockRefs(refs);
      if (encoded !== refsJson) {
        onChange({ refs: encoded });
      }
    },
    [editable, refsJson, onChange],
  );

  const expandHref = chatId
    ? pageId
      ? `/chats/${chatId}?page=${encodeURIComponent(pageId)}&block=${encodeURIComponent(blockId)}`
      : `/chats/${chatId}`
    : "";

  const handleExpand = () => {
    if (!chatId) return;
    void flushOpenEditor().then(() => {
      if (canSplitChatNow()) {
        openChatPane({ chatId, pageId, blockId, refs: allRefs });
      } else if (expandHref) {
        go(expandHref);
      }
    });
  };

  if (isSideBySide) {
    return (
      <div className="chat-block docked" contentEditable={false} onKeyDown={(e) => e.stopPropagation()}>
        <div className="chat-block-head">
          <div className="chat-block-toggle">
            <span className="chat-block-title">{heading}</span>
            <span className="chat-block-meta">Open side by side</span>
          </div>
          <div className="chat-block-actions">
            <button
              type="button"
              className="chat-block-btn"
              onClick={() => closeChatPane(chatId)}
            >
              Return inline
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div
      className={isCollapsed ? "chat-block collapsed" : "chat-block"}
      contentEditable={false}
      onKeyDown={(e) => e.stopPropagation()}
    >
      <div className="chat-block-head">
        <button
          type="button"
          className="chat-block-toggle"
          aria-expanded={!isCollapsed}
          aria-label={isCollapsed ? `Expand chat: ${heading}` : `Collapse chat: ${heading}`}
          onClick={toggleCollapsed}
        >
          <span className="chat-block-chevron" aria-hidden="true">
            {isCollapsed ? "▸" : "▾"}
          </span>
          <span className="chat-block-title">{heading}</span>
          {statusMeta ? <span className="chat-block-meta">{statusMeta}</span> : null}
        </button>
        <div className="chat-block-actions">
          {chatId ? (
            <button
              type="button"
              className="chat-block-btn"
              aria-label={wide ? "Expand chat side by side" : "Expand chat full screen"}
              title={wide ? "Open side by side with content" : "Open full screen"}
              onClick={handleExpand}
            >
              {wide ? "Side by side" : "Expand ↗"}
            </button>
          ) : null}
        </div>
      </div>

      {!isCollapsed && chatId ? (
        <ChatView
          chatId={chatId}
          pageId={pageId}
          initialRefs={initialRefs}
          readOnly={!editable}
          onRefsChange={handleRefsChange}
        />
      ) : null}
    </div>
  );
}
