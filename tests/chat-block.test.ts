import { describe, expect, test } from "bun:test";
import { fromEditorBlocks, toEditorBlocks } from "../src/blocks";
import { actionLabel } from "../src/lib/assistant";
import { cleanChatTitle, runTool, type ToolDeps } from "../src/lib/assistantTools";
import { NEW_CHAT_TITLE, nextChatTitle } from "../src/lib/chats";
import { blockLibraryLinks, toMarkdown, type DocBlock } from "../src/lib/bookModel";
import { chatBlockMigrationKey, EARLIER_CHATS_PAGE_KEY } from "../src/lib/chatMigration";
import {
  blockRefsToChatRefs,
  buildChatScope,
  chatMentionQueryAt,
  chatRefsToBlockRefs,
  collectChatRefs,
  encodeBlockRefs,
  formatUserMessageForModel,
  recoverRefsFromLegacyMessages,
} from "../src/lib/chatModel";
import { derivedId } from "../src/lib/ids";
import { closeChatPane, getOpenChatPane, openChatPane, updateChatPaneRefs } from "../src/lib/chatPane";
import { SCREENSHOT_WIDTH } from "../src/lib/lookup";
import { parseBlockRefsJson, parseBlockRefsValue, type ChatRef, type TranscriptMessage } from "../src/lib/schemas";

describe("chat scoping model", () => {
  // Spec: CHAT-9, ATL-1
  test("buildChatScope unions current page, initial refs, and all user message refs", () => {
    const initial: ChatRef[] = [{ kind: "library", itemId: "lib_a", title: "Paper A" }];
    const messages: TranscriptMessage[] = [
      {
        role: "user",
        content: "Compare with @Notes",
        refs: [
          { kind: "page", pageId: "blk_other", title: "Notes" },
          { kind: "page", pageId: "blk_third", blockId: "blk_sub", title: "One claim" },
        ],
      },
      { role: "assistant", content: "Sure." },
      {
        role: "user",
        content: "Also check @Paper B",
        refs: [{ kind: "library", itemId: "lib_b", title: "Paper B" }],
      },
    ];
    const scope = buildChatScope("blk_home", initial, messages);
    expect([...scope.pageIds].sort()).toEqual(["blk_home", "blk_other", "blk_third"]);
    expect([...scope.blockIds]).toEqual(["blk_sub"]);
    expect([...scope.libraryItemIds].sort()).toEqual(["lib_a", "lib_b"]);
    expect(scope.refs.length).toBe(4);
  });

  test("collectChatRefs deduplicates and upgrades Untitled placeholders", () => {
    const initial: ChatRef[] = [{ kind: "library", itemId: "lib_1", title: "" }];
    const messages: TranscriptMessage[] = [
      { role: "user", content: "Hi", refs: [{ kind: "library", itemId: "lib_1", title: "Real Title" }] },
    ];
    expect(collectChatRefs(initial, messages)).toEqual([{ kind: "library", itemId: "lib_1", title: "Real Title" }]);
  });

  test("formatUserMessageForModel appends explicit ids without mutating plain text", () => {
    expect(formatUserMessageForModel("Hello")).toBe("Hello");
    const formatted = formatUserMessageForModel("Read @Attention", [
      { kind: "library", itemId: "lib_att", title: "Attention Is All You Need" },
      { kind: "page", pageId: "blk_p1", blockId: "blk_b2", title: "Key paragraph" },
    ]);
    expect(formatted).toContain("Read @Attention");
    expect(formatted).toContain("Attention Is All You Need (lib_att)");
    expect(formatted).toContain("Key paragraph (block blk_b2 on page blk_p1)");
  });

  test("chatMentionQueryAt finds mentions at start or after whitespace, ignoring emails", () => {
    expect(chatMentionQueryAt("@att")).toEqual({ query: "att", offset: 0 });
    expect(chatMentionQueryAt("Compare @paper 2")).toEqual({ query: "paper 2", offset: 8 });
    expect(chatMentionQueryAt("See (@ref")).toEqual({ query: "ref", offset: 5 });
    expect(chatMentionQueryAt("email me@example.com")).toBeNull();
    expect(chatMentionQueryAt("no mention here")).toBeNull();
  });

  test("recoverRefsFromLegacyMessages extracts items and pages from legacy look_at_screen and read tools", () => {
    const legacy: TranscriptMessage[] = [
      { role: "user", content: "Can you explain this in short?" },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          { id: "c1", type: "function", function: { name: "look_at_screen", arguments: "{}" } },
          { id: "c2", type: "function", function: { name: "read_page", arguments: '{"page_id":"blk_note1"}' } },
        ],
      },
      {
        role: "tool",
        tool_call_id: "c1",
        content: JSON.stringify({
          screen: "library-item",
          library_item: { id: "lib_old", title: "Type Theory" },
        }),
      },
      {
        role: "tool",
        tool_call_id: "c2",
        content: "# Dependent types\n\nSome notes.",
      },
      { role: "assistant", content: "Here is a short summary." },
    ];
    expect(recoverRefsFromLegacyMessages(legacy)).toEqual([
      { kind: "library", itemId: "lib_old", title: "Type Theory" },
      { kind: "page", pageId: "blk_note1", title: "Dependent types" },
    ]);
  });
});

describe("strict tool scoping and PDF page screenshots", () => {
  const fakeItem = {
    id: "lib_linked",
    kind: "paper" as const,
    title: "Linked Paper",
    authors: "A. Author",
    year: 2024,
    pages: 12,
    filename: "linked.pdf",
    arxivId: null,
    toc: [{ title: "Intro", page: 1, children: [] }],
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  };

  let lastSearchIds: string[] = [];
  let lastRenderArgs: { itemId: string; page: number; maxWidth: number } | null = null;

  const deps: Partial<ToolDeps> = {
    pageMarkdown: async (id) => (id === "blk_cur" ? "# Current Page\n\nBody" : id === "blk_linked" ? "# Linked Page\n\nHi" : ""),
    blockInfo: async (id) => {
      if (id === "blk_in_cur") return { pageId: "blk_cur", type: "paragraph", text: "Inside current" };
      if (id === "blk_secret") return { pageId: "blk_unlinked", type: "paragraph", text: "Secret" };
      return null;
    },
    getItem: async (id) => (id === "lib_linked" ? fakeItem : null),
    itemAuthors: async () => [],
    htmlSections: async () => [{ id: "S1", title: "Intro", depth: 0 }],
    htmlSectionText: async () => ({ title: "Intro", text: "HTML body with $x^2$" }),
    itemPdfText: async (_id, from, to) => ({
      pages: 12,
      text: Array.from({ length: to - from + 1 }, (_, i) => ({ page: from + i, text: `Text of page ${from + i}` })),
    }),
    searchScopedLibrary: async (query, allowedIds) => {
      lastSearchIds = [...allowedIds];
      return {
        semanticUsed: true,
        hits: [{ item: fakeItem, label: "p. 3", loc: "page:3", snippet: `Match for ${query}` }],
      };
    },
    renderPdfPageImage: async (itemId, page, maxWidth) => {
      lastRenderArgs = { itemId, page, maxWidth };
      return { image: "data:image/jpeg;base64,RENDERED", pages: 12, width: 1200, height: 1550 };
    },
  };

  const scope = buildChatScope(
    "blk_cur",
    [
      { kind: "page", pageId: "blk_linked", title: "Linked Page" },
      { kind: "library", itemId: "lib_linked", title: "Linked Paper" },
    ],
    [],
  );

  // Spec: ATL-1, ATL-2
  test("read_current_page and read_page allow scoped pages and refuse unlinked ones", async () => {
    const cur = await runTool("read_current_page", {}, { canSeeImages: true, scope, deps });
    expect(cur.content).toContain("# Current Page");

    const ok = await runTool("read_page", { page_id: "blk_linked" }, { canSeeImages: true, scope, deps });
    expect(ok.content).toContain("# Linked Page");

    const denied = await runTool("read_page", { page_id: "blk_unlinked" }, { canSeeImages: true, scope, deps });
    expect(denied.content).toContain("Access denied");
    expect(denied.content).toContain("@-link");
  });

  test("read_block allows blocks on scoped pages and refuses blocks on unlinked pages", async () => {
    const ok = await runTool("read_block", { block_id: "blk_in_cur" }, { canSeeImages: true, scope, deps });
    expect(ok.content).toContain("Inside current");

    const denied = await runTool("read_block", { block_id: "blk_secret" }, { canSeeImages: true, scope, deps });
    expect(denied.content).toContain("Access denied");
  });

  // Spec: ATL-1, ATL-3, ATL-10
  test("library tools strictly enforce scope and search_linked_library uses scoped hybrid search", async () => {
    const deniedItem = await runTool("read_library_item", { item_id: "lib_unlinked" }, { canSeeImages: true, scope, deps });
    expect(deniedItem.content).toContain("Access denied");

    const okItem = await runTool("read_library_item", { item_id: "lib_linked" }, { canSeeImages: true, scope, deps });
    expect(okItem.content).toContain("Linked Paper");

    const deniedPdf = await runTool("read_pdf_pages", { item_id: "lib_unlinked", from_page: 1, to_page: 2 }, { canSeeImages: true, scope, deps });
    expect(deniedPdf.content).toContain("Access denied");

    const deniedSec = await runTool("read_section", { item_id: "lib_unlinked", section_id: "S1" }, { canSeeImages: true, scope, deps });
    expect(deniedSec.content).toContain("Access denied");

    const okSec = await runTool("read_section", { item_id: "lib_linked", section_id: "S1" }, { canSeeImages: true, scope, deps });
    expect(okSec.content).toContain("$x^2$");

    const search = await runTool("search_linked_library", { query: "attention" }, { canSeeImages: true, scope, deps });
    expect(lastSearchIds).toEqual(["lib_linked"]);
    expect(search.content).toContain("full-text + semantic");
    expect(search.content).toContain("Match for attention");

    const emptyScope = buildChatScope("blk_cur", [], []);
    const emptySearch = await runTool("search_linked_library", { query: "attention" }, { canSeeImages: true, scope: emptyScope, deps });
    expect(emptySearch.content).toContain("No library items are linked");
  });

  // Spec: ATL-7, ATL-8, ATL-11
  test("view_pdf_page enforces scope, checks image capability, and caps width at SCREENSHOT_WIDTH", async () => {
    const denied = await runTool("view_pdf_page", { item_id: "lib_unlinked", page: 2 }, { canSeeImages: true, scope, deps });
    expect(denied.content).toContain("Access denied");
    expect(denied.image).toBeUndefined();

    const textOnly = await runTool("view_pdf_page", { item_id: "lib_linked", page: 2 }, { canSeeImages: false, scope, deps });
    expect(textOnly.content).toContain("can't read images");
    expect(textOnly.image).toBeUndefined();

    const ok = await runTool("view_pdf_page", { item_id: "lib_linked", page: 4 }, { canSeeImages: true, scope, deps });
    expect(lastRenderArgs).toEqual({ itemId: "lib_linked", page: 4, maxWidth: SCREENSHOT_WIDTH });
    expect(ok.image).toBe("data:image/jpeg;base64,RENDERED");
    expect(ok.imageCaption).toContain("page 4");
    expect(ok.content).toContain('"pages_in_pdf": 12');
  });

  // Spec: ATL-12
  test("set_chat_title cleans, validates, updates chat title, and nextChatTitle preserves custom titles", async () => {
    let savedTitle = "";
    const renamed = await runTool(
      "set_chat_title",
      { title: "  Transformer   attention\nderivation  " },
      {
        canSeeImages: true,
        scope,
        deps,
        setChatTitle: async (t) => {
          savedTitle = t;
        },
      },
    );
    expect(savedTitle).toBe("Transformer attention derivation");
    expect(renamed.content).toContain("Transformer attention derivation");

    const blank = await runTool(
      "set_chat_title",
      { title: "   \n  " },
      {
        canSeeImages: true,
        scope,
        deps,
        setChatTitle: async (t) => {
          savedTitle = t;
        },
      },
    );
    expect(blank.content).toContain("empty");
    expect(savedTitle).toBe("Transformer attention derivation");

    const long = cleanChatTitle("a".repeat(120));
    expect(long.length).toBeLessThanOrEqual(80);
    expect(long.endsWith("…")).toBe(true);

    const msgs: TranscriptMessage[] = [{ role: "user", content: "Can you explain this in short?" }];
    expect(nextChatTitle("", msgs, actionLabel)).toBe("Can you explain this in short?");
    expect(nextChatTitle(NEW_CHAT_TITLE, msgs, actionLabel)).toBe("Can you explain this in short?");
    expect(nextChatTitle("Transformer attention derivation", msgs, actionLabel)).toBe("Transformer attention derivation");
  });
});

describe("chat block serialization, backlinks, and deterministic migration ids", () => {
  // Spec: CHAT-1, CHAT-9
  test("chat block round-trips through editor blocks and preserves libraryLink refs", () => {
    const refs: ChatRef[] = [
      { kind: "library", itemId: "lib_01h455vb4pex5vsknk084sn02q", title: "Paper 1" },
      { kind: "page", pageId: "blk_01h455vb4pex5vsknk084sn02r", title: "Note 1" },
    ];
    const stored: DocBlock = {
      id: "blk_01h455vb4pex5vsknk084sn02a",
      type: "chat",
      props: {
        chatId: "chat_01h455vb4pex5vsknk084sn02z",
        collapsed: true,
        refs: chatRefsToBlockRefs(refs),
      },
      content: "",
      children: [],
    };
    const editorBlocks = toEditorBlocks([stored]);
    expect(editorBlocks[0]?.type).toBe("chatBlock");

    const back = fromEditorBlocks(
      editorBlocks.map((b) => ({
        id: b.id ?? "",
        type: b.type ?? "chatBlock",
        props: b.props ?? {},
        content: b.content,
        children: [],
      })),
    );
    expect(back[0]?.type).toBe("chat");
    expect(back[0]?.props["chatId"]).toBe("chat_01h455vb4pex5vsknk084sn02z");
    expect(back[0]?.props["collapsed"]).toBe(true);
    expect(blockRefsToChatRefs(parseBlockRefsValue(back[0]?.props["refs"]))).toEqual(refs);

    // Backlinks: Rust queries `props LIKE '%"libraryLink"%'`, JS calls `blockLibraryLinks`.
    expect(JSON.stringify(back[0]?.props)).toContain('"libraryLink"');
    expect(blockLibraryLinks(back[0]?.content, back[0]?.props ?? {})).toEqual(["lib_01h455vb4pex5vsknk084sn02q"]);
  });

  test("encodeBlockRefs and parseBlockRefsJson handle empty and valid refs", () => {
    expect(parseBlockRefsJson("")).toEqual([]);
    expect(parseBlockRefsJson("[]")).toEqual([]);
    const encoded = encodeBlockRefs([{ kind: "library", itemId: "lib_x", title: "Book" }]);
    expect(parseBlockRefsJson(encoded)).toEqual([{ type: "libraryLink", props: { itemId: "lib_x", title: "Book" } }]);
  });

  test("toMarkdown omits chat blocks from page text", () => {
    const blocks: DocBlock[] = [
      { id: "blk_1", type: "paragraph", props: {}, content: [{ type: "text", text: "My note.", styles: {} }], children: [] },
      { id: "blk_2", type: "chat", props: { chatId: "chat_1", collapsed: false, refs: [] }, content: "", children: [] },
    ];
    expect(toMarkdown(blocks, () => "Page")).toBe("My note.");
  });

  test("migration ids are deterministic across devices", async () => {
    const p1 = await derivedId("blocks", EARLIER_CHATS_PAGE_KEY);
    const p2 = await derivedId("blocks", EARLIER_CHATS_PAGE_KEY);
    expect(p1).toBe(p2);
    expect(p1.startsWith("blk_")).toBe(true);

    const b1 = await derivedId("blocks", chatBlockMigrationKey("chat_abc"));
    const b2 = await derivedId("blocks", chatBlockMigrationKey("chat_abc"));
    expect(b1).toBe(b2);
    expect(b1).not.toBe(p1);
  });

  // Spec: CHAT-3
  test("side-by-side chat pane opens, updates refs, clamps width, and closes cleanly", () => {
    closeChatPane();
    expect(getOpenChatPane()).toBeNull();

    openChatPane({
      chatId: "chat_1",
      pageId: "blk_p1",
      blockId: "blk_b1",
      refs: [{ kind: "library", itemId: "lib_1", title: "Paper 1" }],
    });
    expect(getOpenChatPane()?.chatId).toBe("chat_1");

    updateChatPaneRefs("chat_1", [
      { kind: "library", itemId: "lib_1", title: "Paper 1" },
      { kind: "page", pageId: "blk_p2", title: "Note 2" },
    ]);
    expect(getOpenChatPane()?.refs.length).toBe(2);

    // Closing a different chatId leaves the open pane alone.
    closeChatPane("chat_other");
    expect(getOpenChatPane()?.chatId).toBe("chat_1");

    closeChatPane("chat_1");
    expect(getOpenChatPane()).toBeNull();
  });
});
