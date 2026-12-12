import { useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { transcriptToUi, type UiItem } from "../lib/assistant";
import { retryInChat, sendInChat, stopInChat, useChatSession } from "../lib/assistantRunner";
import { toolLabel } from "../lib/assistantTools";
import { chatMentionQueryAt, chatRefKey, collectChatRefs, dedupeChatRefs } from "../lib/chatModel";
import { splitTypeIds } from "../lib/entities";
import { searchLinkChoices, type LinkChoice } from "../lib/lookup";
import { go, pagePath } from "../lib/navigation";
import type { ChatRef } from "../lib/schemas";
import { EntityChip } from "./EntityChip";
import { Markdown } from "./Markdown";
import "./Chat.css";

function TextWithChips(props: { text: string }) {
  return (
    <>
      {splitTypeIds(props.text).map((part, idx) =>
        typeof part === "string" ? part : <EntityChip key={`${part.id}-${idx}`} id={part.id} />,
      )}
    </>
  );
}

// Spec: CHAT-6
function Activity(props: { item: Extract<UiItem, { kind: "activity" }> }) {
  const summary = `Checked ${props.item.tools.join(" · ")}`;
  if (props.item.notes.length === 0) return <div className="chat-activity">{summary}</div>;
  return (
    <details className="chat-activity">
      <summary>{summary}</summary>
      {props.item.notes.map((n, i) => (
        <p key={i}>
          <TextWithChips text={n} />
        </p>
      ))}
    </details>
  );
}

function refEntityId(ref: ChatRef): string {
  if (ref.kind === "library") return ref.itemId;
  return ref.blockId || ref.pageId;
}

function refFallbackPath(ref: ChatRef): string {
  if (ref.kind === "library") return `/library/${ref.itemId}`;
  return pagePath(ref.pageId, ref.blockId || null);
}

function choiceToRef(choice: LinkChoice): ChatRef {
  if (choice.target.kind === "libraryLink") {
    return { kind: "library", itemId: choice.target.itemId, title: choice.title };
  }
  return {
    kind: "page",
    pageId: choice.target.pageId,
    ...(choice.target.blockId ? { blockId: choice.target.blockId } : {}),
    title: choice.title,
  };
}

export interface ChatViewProps {
  chatId: string;
  pageId: string | null;
  /** Live title of `pageId` when already known by the host screen, used as an immediate fallback. */
  pageTitle?: string;
  initialRefs: readonly ChatRef[];
  /** Full-screen / side-pane flex layout vs compact card inside a page block. */
  fullScreen?: boolean;
  /** Whether the screen currently displays `pageId` (when false, Scope names the owning page instead of "This page"). */
  onOwningPage?: boolean;
  /** Read-only mode (e.g. page history view). */
  readOnly?: boolean;
  /** Called when the chat's linked references grow, so the owning block can sync `props.refs`. */
  onRefsChange?: (refs: ChatRef[]) => void;
}

// Spec: CHAT-1, CHAT-2, CHAT-4, CHAT-5, CHAT-9, AST-3
/** A chat thread with strict scope strip and `@`-mention composer (inline in a page or full-screen). */
export function ChatView(props: ChatViewProps) {
  const { chatId, pageId, pageTitle, initialRefs, fullScreen = false, onOwningPage = !fullScreen, readOnly = false, onRefsChange } = props;
  const s = useChatSession(chatId);
  const [draft, setDraft] = useState("");
  const [caret, setCaret] = useState(0);
  const [draftRefs, setDraftRefs] = useState<ChatRef[]>([]);
  const [choices, setChoices] = useState<LinkChoice[]>([]);
  const [activeIndex, setActiveIndex] = useState(0);
  const [menuDismissedAt, setMenuDismissedAt] = useState<number | null>(null);

  const bodyRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const didMountRef = useRef(false);

  const items = useMemo(() => transcriptToUi(s.messages, toolLabel), [s.messages]);
  const scopeRefs = useMemo(() => collectChatRefs(initialRefs, s.messages), [initialRefs, s.messages]);
  const busy = s.status === "running";
  const blocked = busy || s.status === "elsewhere" || readOnly;

  // Sync any newly discovered refs from synced messages back to the owning block's props.
  const initialKeys = useMemo(() => new Set(initialRefs.map(chatRefKey)), [initialRefs]);
  useEffect(() => {
    if (!onRefsChange || scopeRefs.length === 0) return;
    const hasNew = scopeRefs.some((r) => !initialKeys.has(chatRefKey(r)));
    if (hasNew) onRefsChange(scopeRefs);
  }, [scopeRefs, initialKeys, onRefsChange]);

  // Keep the chat log scrolled to the newest message without jumping the outer page on mount.
  useEffect(() => {
    const el = bodyRef.current;
    if (!el) return;
    if (!didMountRef.current) {
      didMountRef.current = true;
      el.scrollTop = el.scrollHeight;
      return;
    }
    el.scrollTop = el.scrollHeight;
  }, [items.length, s.streaming, s.activeTools.length, s.status]);

  // Auto-size composer textarea without showing a scrollbar on short drafts.
  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = "auto";
    const next = Math.min(el.scrollHeight, 130);
    el.style.height = `${next}px`;
    el.style.overflowY = el.scrollHeight > 130 ? "auto" : "hidden";
  }, [draft]);

  // Detect `@query` before the cursor for live mention autocomplete.
  const mention = useMemo(() => chatMentionQueryAt(draft.slice(0, caret)), [draft, caret]);
  const mentionQuery = mention?.query ?? null;
  const menuOpen = !blocked && mention !== null && menuDismissedAt !== mention.offset;

  useEffect(() => {
    if (!menuOpen || mentionQuery === null) {
      setChoices([]);
      return;
    }
    let live = true;
    void searchLinkChoices(mentionQuery, pageId)
      .then((found) => {
        if (!live) return;
        setChoices(found);
        setActiveIndex(0);
      })
      .catch(() => {
        if (live) setChoices([]);
      });
    return () => {
      live = false;
    };
  }, [menuOpen, mentionQuery, pageId]);

  const pickChoice = (choice: LinkChoice) => {
    const ref = choiceToRef(choice);
    setDraftRefs((prev) => dedupeChatRefs([...prev, ref]));
    if (mention) {
      const before = draft.slice(0, mention.offset);
      const after = draft.slice(caret);
      const inserted = `@${choice.title} `;
      const next = `${before}${inserted}${after}`;
      const nextCaret = before.length + inserted.length;
      setDraft(next);
      setCaret(nextCaret);
      setMenuDismissedAt(null);
      requestAnimationFrame(() => {
        const el = inputRef.current;
        if (el) {
          el.focus();
          el.setSelectionRange(nextCaret, nextCaret);
        }
      });
    } else {
      setMenuDismissedAt(null);
    }
  };

  const triggerMentionButton = () => {
    if (blocked) return;
    const el = inputRef.current;
    const pos = el ? (el.selectionStart ?? draft.length) : draft.length;
    if (mention && menuOpen) {
      setMenuDismissedAt(mention.offset);
      el?.focus();
      return;
    }
    const before = draft.slice(0, pos);
    const after = draft.slice(pos);
    const needsSpace = before.length > 0 && !/[\s([—–-]$/.test(before);
    const prefix = needsSpace ? " @" : "@";
    const next = `${before}${prefix}${after}`;
    const nextCaret = before.length + prefix.length;
    setDraft(next);
    setCaret(nextCaret);
    setMenuDismissedAt(null);
    requestAnimationFrame(() => {
      const target = inputRef.current;
      if (target) {
        target.focus();
        target.setSelectionRange(nextCaret, nextCaret);
      }
    });
  };

  const removeDraftRef = (key: string) => {
    setDraftRefs((prev) => prev.filter((r) => chatRefKey(r) !== key));
  };

  const submitMessage = (text: string) => {
    if (blocked || !chatId) return;
    const refsToSend = draftRefs.length > 0 ? [...draftRefs] : undefined;
    if (refsToSend && onRefsChange) {
      onRefsChange(dedupeChatRefs([...scopeRefs, ...refsToSend]));
    }
    setDraft("");
    setCaret(0);
    setDraftRefs([]);
    setMenuDismissedAt(null);
    void sendInChat(chatId, text, { pageId, initialRefs: scopeRefs, refs: refsToSend });
  };

  const submit = (e?: FormEvent) => {
    e?.preventDefault();
    const text = draft.trim();
    if (!text || blocked) return;
    submitMessage(text);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    // Keep keyboard events inside the chat composer so the surrounding BlockNote editor doesn't intercept them.
    e.stopPropagation();
    if (menuOpen && choices.length > 0) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setActiveIndex((i) => (i + 1) % choices.length);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setActiveIndex((i) => (i - 1 + choices.length) % choices.length);
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        const picked = choices[activeIndex];
        if (picked) {
          e.preventDefault();
          pickChoice(picked);
          return;
        }
      }
    }
    if (menuOpen && e.key === "Escape" && mention) {
      e.preventDefault();
      setMenuDismissedAt(mention.offset);
      return;
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      submit();
    }
  };

  const retryCtx = { pageId, initialRefs: scopeRefs };
  const pageAlreadyInRefs = pageId !== null && scopeRefs.some((r) => r.kind === "page" && r.pageId === pageId && !r.blockId);
  const hasThreadContent =
    items.length > 0 || busy || s.status === "elsewhere" || s.status === "no-key" || (s.status === "error" && Boolean(s.error));

  return (
    <div className={fullScreen ? "chat chat-full" : "chat chat-inline"}>
      <div className="chat-scope" aria-label="Chat scope">
        <span className="chat-scope-label">Scope</span>
        {pageId ? (
          onOwningPage ? (
            <span className="chat-scope-pill">This page</span>
          ) : !pageAlreadyInRefs ? (
            <EntityChip id={pageId} {...(pageTitle ? { fallbackTitle: pageTitle } : {})} fallbackPath={pagePath(pageId)} />
          ) : null
        ) : null}
        {scopeRefs.map((ref) => (
          <EntityChip
            key={chatRefKey(ref)}
            id={refEntityId(ref)}
            {...(ref.title ? { fallbackTitle: ref.title } : {})}
            fallbackPath={refFallbackPath(ref)}
          />
        ))}
        {scopeRefs.length === 0 && !readOnly ? <span className="chat-scope-hint">Type @ to link pages or library items</span> : null}
      </div>

      {fullScreen || hasThreadContent ? (
        <div ref={bodyRef} className="assistant-body">
          <div className="assistant-log">
            {items.map((item, i) =>
              item.kind === "user" ? (
                <div key={i} className="assistant-turn user">
                  {item.action ? <span className="assistant-chip static">{item.action}</span> : <TextWithChips text={item.text} />}
                  {item.refs.length > 0 ? (
                    <div className="chat-turn-refs">
                      {item.refs.map((ref) => (
                        <EntityChip
                          key={chatRefKey(ref)}
                          id={refEntityId(ref)}
                          {...(ref.title ? { fallbackTitle: ref.title } : {})}
                          fallbackPath={refFallbackPath(ref)}
                        />
                      ))}
                    </div>
                  ) : null}
                </div>
              ) : item.kind === "activity" ? (
                <Activity key={i} item={item} />
              ) : (
                <div key={i} className="assistant-turn reply">
                  <Markdown text={item.text} />
                </div>
              ),
            )}

            {busy && s.activeTools.length > 0 ? <div className="chat-activity">Checking {s.activeTools.join(" · ")}…</div> : null}
            {busy && s.streaming ? (
              <div className="assistant-turn reply">
                <Markdown text={s.streaming} />
              </div>
            ) : null}
            {busy && !s.streaming && s.activeTools.length === 0 ? <div className="assistant-thinking">Thinking…</div> : null}
            {s.status === "elsewhere" ? <div className="assistant-thinking">Another device is answering this. Its answer arrives with sync.</div> : null}
            {s.status === "no-key" ? (
              <div className="assistant-error">
                The assistant uses your own OpenRouter key.{" "}
                <a
                  href="/settings/ai"
                  onClick={(e) => {
                    e.preventDefault();
                    go("/settings/ai");
                  }}
                >
                  Add it in Settings
                </a>
                , then retry.{" "}
                <button type="button" className="assistant-ghost" onClick={() => void retryInChat(chatId, retryCtx)}>
                  Retry
                </button>
              </div>
            ) : null}
            {s.status === "error" && s.error ? (
              <div className="assistant-error">
                {s.error}{" "}
                <button type="button" className="assistant-ghost" onClick={() => void retryInChat(chatId, retryCtx)}>
                  Retry
                </button>
              </div>
            ) : null}
          </div>
        </div>
      ) : null}

      {!readOnly ? (
        <div className="chat-composer-wrap">
          {menuOpen ? (
            <div className="chat-mention-menu" role="listbox" aria-label="Link a page or library item">
              {choices.length === 0 ? (
                <div className="chat-mention-empty">No matching pages or library items</div>
              ) : (
                choices.map((c, idx) => (
                  <button
                    key={c.key}
                    type="button"
                    role="option"
                    aria-selected={idx === activeIndex}
                    className={idx === activeIndex ? "chat-mention-item active" : "chat-mention-item"}
                    onMouseDown={(e) => {
                      e.preventDefault();
                      pickChoice(c);
                    }}
                  >
                    <span className="chat-mention-main">
                      <span className="chat-mention-title">{c.title || "Untitled"}</span>
                      <span className="chat-mention-group">{c.group}</span>
                    </span>
                    {c.subtext ? <span className="chat-mention-sub">{c.subtext}</span> : null}
                  </button>
                ))
              )}
            </div>
          ) : null}

          {draftRefs.length > 0 ? (
            <div className="chat-draft-refs" aria-label="Linked to this message">
              {draftRefs.map((ref) => {
                const key = chatRefKey(ref);
                return (
                  <span key={key} className="chat-draft-chip">
                    <span className="chat-draft-chip-label">{ref.title || "Untitled"}</span>
                    <button
                      type="button"
                      className="chat-draft-chip-remove"
                      aria-label={`Remove ${ref.title || "link"}`}
                      onClick={() => removeDraftRef(key)}
                    >
                      ×
                    </button>
                  </span>
                );
              })}
            </div>
          ) : null}

          <form className="assistant-input" onSubmit={submit}>
            <button
              type="button"
              className="chat-attach-btn"
              aria-label="Link a page or library item"
              title="Link a page or library item (@)"
              disabled={blocked}
              onClick={triggerMentionButton}
            >
              @
            </button>
            <textarea
              ref={inputRef}
              className="chat-composer-input"
              rows={1}
              value={draft}
              placeholder="Ask… (@ to link)"
              onChange={(e) => {
                setDraft(e.target.value);
                setCaret(e.target.selectionStart ?? e.target.value.length);
              }}
              onClick={(e) => setCaret(e.currentTarget.selectionStart ?? draft.length)}
              onKeyUp={(e) => setCaret(e.currentTarget.selectionStart ?? draft.length)}
              onKeyDown={onKeyDown}
            />
            {busy ? (
              <button type="button" className="chat-stop-btn" onClick={() => stopInChat(chatId)}>
                Stop
              </button>
            ) : (
              <button type="submit" className="button-primary" disabled={!draft.trim() || blocked}>
                Send
              </button>
            )}
          </form>
        </div>
      ) : null}
    </div>
  );
}
