import { useCallback, useEffect, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { ChatView } from "../components/ChatView";
import { MoreMenu } from "../components/MoreMenu";
import { removeChat, useChatSession } from "../lib/assistantRunner";
import { updateChatBlockProps } from "../lib/book";
import { findChatOwner, type ChatOwner } from "../lib/chatMigration";
import { chatRefsToBlockRefs } from "../lib/chatModel";
import { closeChatPane, openChatPane, useAppLayout } from "../lib/chatPane";
import { NEW_CHAT_TITLE } from "../lib/chats";
import { useTablesVersion } from "../lib/live";
import { pagePath } from "../lib/navigation";
import { usePageIndex } from "../lib/pageIndex";
import type { ChatRef } from "../lib/schemas";

// Spec: CHAT-2, CHAT-9
/** One chat block expanded full screen, at `/chats/<id>`, with a link back to its page. */
export default function ChatPage() {
  const { id = "" } = useParams();
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const session = useChatSession(id || null);
  const blocksVersion = useTablesVersion(["blocks"]);
  const [owner, setOwner] = useState<ChatOwner | null>(null);
  const wide = useAppLayout(true).canSplitChat;

  useEffect(() => {
    closeChatPane();
  }, [id]);

  const pageHint = searchParams.get("page");
  const blockHint = searchParams.get("block");

  useEffect(() => {
    if (!id) return;
    let live = true;
    void findChatOwner(id).then((found) => {
      if (live) setOwner(found);
    });
    return () => {
      live = false;
    };
  }, [id, blocksVersion]);

  const pageIndex = usePageIndex();
  const pageId = owner?.pageId ?? pageHint ?? null;
  const blockId = owner?.blockId ?? blockHint ?? null;
  const backTo = pageId ? pagePath(pageId, blockId) : "/";
  const resolvedPageTitle = (pageId ? pageIndex.titles.get(pageId) : undefined) ?? owner?.pageTitle;
  const backLabel = resolvedPageTitle ?? (pageId ? "Back to page" : "Book");
  const title = session.title && session.title !== NEW_CHAT_TITLE ? session.title : "Chat";

  const handleRefsChange = useCallback(
    (refs: ChatRef[]) => {
      if (!blockId) return;
      void updateChatBlockProps(blockId, { refs: chatRefsToBlockRefs(refs) });
    },
    [blockId],
  );

  return (
    <div className="chat-screen">
      <div className="library-item-bar">
        <Link to={backTo} aria-label={backLabel}>
          ←<span className="back-word"> {backLabel}</span>
        </Link>
        <span className="library-item-title">{title}</span>
        <div className="page-actions">
          {wide && pageId && id ? (
            <button
              type="button"
              onClick={() => {
                openChatPane({ chatId: id, pageId, blockId, refs: owner?.refs ?? [] });
                void navigate(backTo);
              }}
            >
              Side by side
            </button>
          ) : null}
          {/* Spec: CHAT-6, APP-12 */}
          <MoreMenu
            label="More for this chat"
            actions={[
              {
                label: "Delete chat",
                confirm: "Really delete this chat?",
                danger: true,
                onClick: () => void removeChat(id).then(() => navigate(backTo, { replace: true })),
              },
            ]}
          />
        </div>
      </div>
      {id ? (
        <ChatView
          chatId={id}
          pageId={pageId}
          {...(resolvedPageTitle ? { pageTitle: resolvedPageTitle } : {})}
          initialRefs={owner?.refs ?? []}
          fullScreen
          onRefsChange={handleRefsChange}
        />
      ) : null}
    </div>
  );
}
