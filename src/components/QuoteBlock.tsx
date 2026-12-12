// ---------------------------------------------------------------------------
// A quote block in the editor (QUOTE-1, QUOTE-2, QUOTE-3): quoted inline text
// set visually apart from prose, with an optional attribution line that holds
// free text and inline `@` links to pages, blocks and library items.
//
// When not being edited, the attribution renders statically with the same
// clickable link chips as the rest of the editor. While being edited, it
// mounts a lightweight single-line TipTap editor (no `.bn-editor` classes,
// so page scroll tracking and drag handles see only the page's editor) with
// the shared `@` link menu.
// ---------------------------------------------------------------------------

import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Editor, Mark, Node } from "@tiptap/core";
import { LibraryLinkView } from "../blocks/inline/libraryLink";
import { PageLinkView } from "../blocks/inline/pageLink";
import { loadBlock, plainText } from "../lib/book";
import { parseContent } from "../lib/bookModel";
import { fieldsOf } from "../lib/guards";
import { getItem } from "../lib/library";
import { searchLinkChoices, type LinkChoice } from "../lib/linkMenu";
import { useCurrentPageId } from "../lib/pageContext";
import { pageTitleNow } from "../lib/pageIndex";
import {
  attributionQueryAt,
  attributionToTipTap,
  encodeAttribution,
  tipTapToAttribution,
  trimAttribution,
} from "../lib/quoteModel";
import { parseAttributionJson, type AttributionRun } from "../lib/schemas";

// ---------------------------------------------------------------------------
// Single-line TipTap schema for editing the attribution line
// ---------------------------------------------------------------------------

const AttrDoc = Node.create({
  name: "doc",
  topNode: true,
  content: "paragraph",
});

const AttrParagraph = Node.create({
  name: "paragraph",
  content: "inline*",
  renderHTML: () => ["p", 0],
});

const AttrText = Node.create({
  name: "text",
  group: "inline",
});

const AttrBold = Mark.create({
  name: "bold",
  parseHTML: () => [{ tag: "strong" }, { tag: "b" }],
  renderHTML: () => ["strong", 0],
  addKeyboardShortcuts() {
    return { "Mod-b": () => this.editor.commands.toggleMark(this.name) };
  },
});

const AttrItalic = Mark.create({
  name: "italic",
  parseHTML: () => [{ tag: "em" }, { tag: "i" }],
  renderHTML: () => ["em", 0],
  addKeyboardShortcuts() {
    return { "Mod-i": () => this.editor.commands.toggleMark(this.name) };
  },
});

const AttrCode = Mark.create({
  name: "code",
  parseHTML: () => [{ tag: "code" }],
  renderHTML: () => ["code", 0],
  addKeyboardShortcuts() {
    return { "Mod-e": () => this.editor.commands.toggleMark(this.name) };
  },
});

const AttrStrike = Mark.create({
  name: "strike",
  parseHTML: () => [{ tag: "s" }, { tag: "del" }],
  renderHTML: () => ["s", 0],
});

const AttrPageLink = Node.create({
  name: "pageLink",
  group: "inline",
  inline: true,
  atom: true,
  selectable: true,
  addAttributes: () => ({
    pageId: { default: "" },
    blockId: { default: "" },
  }),
  renderHTML: ({ HTMLAttributes }) => ["span", { ...HTMLAttributes, class: "page-link" }],
  addNodeView() {
    return ({ node }) => {
      const attrs = fieldsOf(node.attrs);
      const pageId = attrs && typeof attrs["pageId"] === "string" ? attrs["pageId"] : "";
      const blockId = attrs && typeof attrs["blockId"] === "string" ? attrs["blockId"] : "";
      const dom = document.createElement("span");
      dom.className = "page-link";
      dom.contentEditable = "false";
      dom.textContent = pageTitleNow(pageId);
      let alive = true;
      if (blockId) {
        void loadBlock(blockId).then((row) => {
          if (!alive || !row || row.deletedAt !== null) return;
          const snippet = plainText(parseContent(row.content)).slice(0, 48);
          if (!snippet) return;
          const sub = document.createElement("span");
          sub.className = "page-link-block";
          sub.textContent = ` › ${snippet}`;
          dom.appendChild(sub);
        });
      }
      return {
        dom,
        destroy: () => {
          alive = false;
        },
      };
    };
  },
});

const AttrLibraryLink = Node.create({
  name: "libraryLink",
  group: "inline",
  inline: true,
  atom: true,
  selectable: true,
  addAttributes: () => ({
    itemId: { default: "" },
  }),
  renderHTML: ({ HTMLAttributes }) => ["span", { ...HTMLAttributes, class: "page-link library-link" }],
  addNodeView() {
    return ({ node }) => {
      const attrs = fieldsOf(node.attrs);
      const itemId = attrs && typeof attrs["itemId"] === "string" ? attrs["itemId"] : "";
      const dom = document.createElement("span");
      dom.className = "page-link library-link";
      dom.contentEditable = "false";
      dom.textContent = "…";
      let alive = true;
      void getItem(itemId)
        .then((item) => {
          if (!alive) return;
          if (item) {
            dom.textContent = item.title || "Untitled";
          } else {
            dom.className = "page-link library-link missing";
            dom.textContent = "Not in the library";
          }
        })
        .catch(() => {
          if (!alive) return;
          dom.className = "page-link library-link missing";
          dom.textContent = "Not in the library";
        });
      return {
        dom,
        destroy: () => {
          alive = false;
        },
      };
    };
  },
});

// ---------------------------------------------------------------------------
// Static rendering of an attribution line
// ---------------------------------------------------------------------------

function StyledRun(props: { run: Extract<AttributionRun, { type: "text" }> }) {
  let node: ReactNode = props.run.text;
  if (props.run.styles.code === true) node = <code>{node}</code>;
  if (props.run.styles.bold === true) node = <strong>{node}</strong>;
  if (props.run.styles.italic === true) node = <em>{node}</em>;
  if (props.run.styles.strike === true) node = <s>{node}</s>;
  return <>{node}</>;
}

function AttributionRuns(props: { runs: readonly AttributionRun[] }) {
  return (
    <>
      {props.runs.map((run, i) => {
        if (run.type === "text") return <StyledRun key={i} run={run} />;
        if (run.type === "pageLink") return <PageLinkView key={i} pageId={run.props.pageId} blockId={run.props.blockId} />;
        return <LibraryLinkView key={i} itemId={run.props.itemId} />;
      })}
    </>
  );
}

// ---------------------------------------------------------------------------
// Active `@` link editor for the attribution line
// ---------------------------------------------------------------------------

interface MentionState {
  query: string;
  from: number;
  to: number;
}

function AttributionEditor(props: {
  initialRuns: readonly AttributionRun[];
  onChange: (encoded: string) => void;
  onFinish: (encoded: string, returnFocus: boolean) => void;
}) {
  const pageId = useCurrentPageId();
  const hostRef = useRef<HTMLDivElement | null>(null);
  const editorRef = useRef<Editor | null>(null);
  const finishedRef = useRef(false);
  const dismissedAtRef = useRef<number | null>(null);
  const initialEncodedRef = useRef(encodeAttribution(props.initialRuns));

  const [empty, setEmpty] = useState(props.initialRuns.length === 0);
  const [mention, setMention] = useState<MentionState | null>(null);
  const [choices, setChoices] = useState<LinkChoice[]>([]);
  const [activeIndex, setActiveIndex] = useState(0);

  const mentionRef = useRef<MentionState | null>(null);
  mentionRef.current = mention;
  const choicesRef = useRef<LinkChoice[]>([]);
  choicesRef.current = choices;
  const activeIndexRef = useRef(0);
  activeIndexRef.current = activeIndex;
  const onChangeRef = useRef(props.onChange);
  onChangeRef.current = props.onChange;
  const onFinishRef = useRef(props.onFinish);
  onFinishRef.current = props.onFinish;

  const commitAndFinish = useCallback((returnFocus: boolean) => {
    if (finishedRef.current) return;
    finishedRef.current = true;
    const ed = editorRef.current;
    const runs = ed ? trimAttribution(tipTapToAttribution(ed.getJSON())) : trimAttribution(props.initialRuns);
    onFinishRef.current(encodeAttribution(runs), returnFocus);
  }, [props.initialRuns]);

  const cancelAndFinish = useCallback(() => {
    if (finishedRef.current) return;
    finishedRef.current = true;
    onFinishRef.current(initialEncodedRef.current, true);
  }, []);

  const selectChoice = useCallback((choice: LinkChoice) => {
    const ed = editorRef.current;
    const m = mentionRef.current;
    if (!ed || !m) return;
    const node =
      choice.target.kind === "pageLink"
        ? { type: "pageLink", attrs: { pageId: choice.target.pageId, blockId: choice.target.blockId } }
        : { type: "libraryLink", attrs: { itemId: choice.target.itemId } };
    dismissedAtRef.current = null;
    setMention(null);
    ed.chain()
      .focus()
      .insertContentAt({ from: m.from, to: m.to }, [node, { type: "text", text: " " }])
      .run();
  }, []);

  const selectChoiceRef = useRef(selectChoice);
  selectChoiceRef.current = selectChoice;
  const commitRef = useRef(commitAndFinish);
  commitRef.current = commitAndFinish;
  const cancelRef = useRef(cancelAndFinish);
  cancelRef.current = cancelAndFinish;

  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;

    const inspectMention = (ed: Editor) => {
      const { selection } = ed.state;
      if (!selection.empty) {
        setMention(null);
        dismissedAtRef.current = null;
        return;
      }
      const before = selection.$from.nodeBefore;
      if (!before || !before.isText || typeof before.text !== "string") {
        setMention(null);
        dismissedAtRef.current = null;
        return;
      }
      const hit = attributionQueryAt(before.text);
      if (!hit) {
        setMention(null);
        dismissedAtRef.current = null;
        return;
      }
      const start = selection.from - (before.text.length - hit.offset);
      if (dismissedAtRef.current === start) {
        setMention(null);
        return;
      }
      dismissedAtRef.current = null;
      setMention({ query: hit.query, from: start, to: selection.from });
    };

    const ed = new Editor({
      element: el,
      extensions: [AttrDoc, AttrParagraph, AttrText, AttrBold, AttrItalic, AttrCode, AttrStrike, AttrPageLink, AttrLibraryLink],
      content: attributionToTipTap(props.initialRuns),
      autofocus: "end",
      editorProps: {
        attributes: {
          class: "quote-attr-input",
          role: "textbox",
          "aria-label": "Quote attribution",
        },
        // Paste as plain single-line text so foreign HTML never breaks the line.
        clipboardTextParser: (text, $context) => {
          const singleLine = text.replace(/\s+/g, " ");
          return $context.doc.type.schema.text(singleLine).slice(0);
        },
        handleKeyDown: (_view, event) => {
          const m = mentionRef.current;
          if (m !== null) {
            const list = choicesRef.current;
            if (event.key === "ArrowDown") {
              event.preventDefault();
              if (list.length > 0) setActiveIndex((i) => (i + 1) % list.length);
              return true;
            }
            if (event.key === "ArrowUp") {
              event.preventDefault();
              if (list.length > 0) setActiveIndex((i) => (i - 1 + list.length) % list.length);
              return true;
            }
            if ((event.key === "Enter" || event.key === "Tab") && list.length > 0) {
              event.preventDefault();
              const chosen = list[activeIndexRef.current] ?? list[0];
              if (chosen) selectChoiceRef.current(chosen);
              return true;
            }
            if (event.key === "Escape") {
              event.preventDefault();
              dismissedAtRef.current = m.from;
              setMention(null);
              return true;
            }
          }
          if (event.key === "Enter") {
            event.preventDefault();
            commitRef.current(true);
            return true;
          }
          if (event.key === "Escape") {
            event.preventDefault();
            cancelRef.current();
            return true;
          }
          if (event.key === "Backspace" && tipTapToAttribution(ed.getJSON()).length === 0) {
            event.preventDefault();
            commitRef.current(true);
            return true;
          }
          return false;
        },
      },
      onUpdate: ({ editor: cur }) => {
        const runs = tipTapToAttribution(cur.getJSON());
        setEmpty(runs.length === 0);
        onChangeRef.current(encodeAttribution(runs));
        inspectMention(cur);
      },
      onSelectionUpdate: ({ editor: cur }) => {
        inspectMention(cur);
      },
      onBlur: () => {
        commitRef.current(false);
      },
    });
    editorRef.current = ed;

    return () => {
      editorRef.current = null;
      ed.destroy();
    };
    // Mount once per edit session; initialRuns is read on open only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Load `@` link choices whenever the active query changes.
  const mentionQuery = mention?.query ?? null;
  useEffect(() => {
    if (mentionQuery === null) {
      setChoices([]);
      setActiveIndex(0);
      return;
    }
    let live = true;
    void searchLinkChoices(mentionQuery, pageId).then((found) => {
      if (!live) return;
      setChoices(found);
      setActiveIndex(0);
    });
    return () => {
      live = false;
    };
  }, [mentionQuery, pageId]);

  const grouped = useMemo(() => {
    const out: { group: LinkChoice["group"]; items: { choice: LinkChoice; flatIndex: number }[] }[] = [];
    choices.forEach((choice, flatIndex) => {
      const last = out[out.length - 1];
      if (last && last.group === choice.group) last.items.push({ choice, flatIndex });
      else out.push({ group: choice.group, items: [{ choice, flatIndex }] });
    });
    return out;
  }, [choices]);

  return (
    <div className="quote-attr-edit">
      <span className="quote-emdash" aria-hidden>
        —
      </span>
      <div className="quote-attr-field" data-empty={empty || undefined}>
        <div ref={hostRef} className="quote-attr-host" />
        {empty ? (
          <span className="quote-attr-placeholder" aria-hidden>
            Attribution or @ to link…
          </span>
        ) : null}
        {mention !== null && choices.length > 0 ? (
          <div className="quote-link-menu" role="listbox" aria-label="Link to page or library item">
            {grouped.map((section) => (
              <Fragment key={section.group}>
                <div className="quote-link-group">{section.group}</div>
                {section.items.map(({ choice, flatIndex }) => (
                  <button
                    key={choice.key}
                    type="button"
                    role="option"
                    aria-selected={flatIndex === activeIndex}
                    className={flatIndex === activeIndex ? "quote-link-option active" : "quote-link-option"}
                    onMouseEnter={() => setActiveIndex(flatIndex)}
                    onMouseDown={(e) => {
                      // Prevent blurring the attribution editor before inserting the chip.
                      e.preventDefault();
                      selectChoice(choice);
                    }}
                  >
                    <span className="quote-link-title">{choice.title}</span>
                    {choice.subtext ? <span className="quote-link-subtext">{choice.subtext}</span> : null}
                  </button>
                ))}
              </Fragment>
            ))}
          </div>
        ) : null}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// The quote block itself
// ---------------------------------------------------------------------------

// Spec: QUOTE-1, QUOTE-2, QUOTE-3
export function QuoteBlock(props: {
  attribution: string;
  editable: boolean;
  contentRef: (node: HTMLElement | null) => void;
  onAttributionChange: (next: string) => void;
  onReturnFocus: () => void;
}) {
  const runs = useMemo(() => parseAttributionJson(props.attribution), [props.attribution]);
  const [editing, setEditing] = useState(false);

  // Stop editing if the editor switches to read-only.
  useEffect(() => {
    if (!props.editable) setEditing(false);
  }, [props.editable]);

  const startEdit = () => {
    if (props.editable) setEditing(true);
  };

  return (
    <figure className="quote-block" data-has-attribution={runs.length > 0 || editing || undefined}>
      <blockquote className="quote-body" ref={props.contentRef} />
      <div className="quote-footer" contentEditable={false} onKeyDown={(e) => e.stopPropagation()}>
        {editing ? (
          <AttributionEditor
            initialRuns={runs}
            onChange={(next) => {
              if (next !== props.attribution) props.onAttributionChange(next);
            }}
            onFinish={(next, returnFocus) => {
              setEditing(false);
              if (next !== props.attribution) props.onAttributionChange(next);
              if (returnFocus) setTimeout(props.onReturnFocus, 0);
            }}
          />
        ) : runs.length > 0 ? (
          <figcaption
            className={props.editable ? "quote-attribution editable" : "quote-attribution"}
            onClick={props.editable ? startEdit : undefined}
          >
            <span className="quote-emdash" aria-hidden>
              —
            </span>
            <span className="quote-attribution-text">
              <AttributionRuns runs={runs} />
              {props.editable ? (
                <button
                  type="button"
                  className="quote-edit-attr"
                  aria-label="Edit attribution"
                  onClick={(e) => {
                    e.stopPropagation();
                    startEdit();
                  }}
                >
                  Edit
                </button>
              ) : null}
            </span>
          </figcaption>
        ) : props.editable ? (
          <button type="button" className="quote-add-attr" onClick={startEdit}>
            — Add attribution
          </button>
        ) : null}
      </div>
    </figure>
  );
}
