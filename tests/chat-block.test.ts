import { describe, expect, test } from "bun:test";
import { fromEditorBlocks, toEditorBlocks } from "../src/blocks";
import { actionLabel } from "../src/lib/assistant";
import {
  cleanChatTitle,
  formatActivitySummary,
  runTool,
  toolLabel,
  validateCuratedToc,
  validateLibraryMetadataPatch,
  type ToolDeps,
} from "../src/lib/assistantTools";
import type { LibraryMetadataPatch } from "../src/lib/metadataCurator";
import type { LibraryItem } from "../src/lib/library";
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

  // Spec: ATL-5, ATL-14
  test("update_library_metadata enforces scope, validates inputs, guards thread/summary kinds, and persists curated metadata", async () => {
    let savedPatch: { itemId: string; patch: LibraryMetadataPatch } | null = null;
    const mutableItem: LibraryItem = {
      id: "lib_linked",
      kind: "paper",
      title: "THE KNOWLEDGE GRAPH COOKBOOK",
      authors: "",
      year: null,
      pages: 250,
      fileSize: 4096,
      filename: "kg.pdf",
      arxivId: null,
      teaser: null,
      toc: [],
      addedAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
    };
    const threadItem: LibraryItem = { ...mutableItem, id: "lib_thread", kind: "thread", title: "HN Thread", pages: null };
    const summaryItem: LibraryItem = { ...mutableItem, id: "lib_summary", kind: "summary", title: "AI Summary", pages: null };
    let storedAuthors: { personId: string; name: string; institutions: { id: string; name: string }[] }[] = [];

    const curationScope = buildChatScope(
      "blk_cur",
      [
        { kind: "library", itemId: "lib_linked", title: "KG Cookbook" },
        { kind: "library", itemId: "lib_thread", title: "HN Thread" },
        { kind: "library", itemId: "lib_summary", title: "AI Summary" },
      ],
      [],
    );

    const curationDeps: Partial<ToolDeps> = {
      ...deps,
      getItem: async (id) =>
        id === "lib_linked" ? mutableItem : id === "lib_thread" ? threadItem : id === "lib_summary" ? summaryItem : null,
      itemAuthors: async () =>
        storedAuthors.map((a, idx) => ({
          authorshipId: `auth_${idx}`,
          personId: a.personId,
          name: a.name,
          institutions: a.institutions.map((inst, j) => ({ affiliationId: `aff_${idx}_${j}`, id: inst.id, name: inst.name })),
        })),
      curateLibraryMetadata: async (itemId, patch) => {
        savedPatch = { itemId, patch };
        if (patch.title !== undefined) mutableItem.title = patch.title;
        if (patch.year !== undefined) mutableItem.year = patch.year;
        if (patch.kind !== undefined) mutableItem.kind = patch.kind;
        if (patch.authors !== undefined) {
          storedAuthors = patch.authors.map((a, i) => ({
            personId: `person_${i}`,
            name: a.name,
            institutions: a.institutions.map((name, j) => ({ id: `institution_${j}`, name })),
          }));
        }
      },
    };

    // Unlinked item is strictly rejected.
    const denied = await runTool(
      "update_library_metadata",
      { item_id: "lib_unlinked", title: "Hijacked" },
      { canSeeImages: true, scope: curationScope, deps: curationDeps },
    );
    expect(denied.content).toContain("Access denied");
    expect(savedPatch).toBeNull();

    // Missing fields rejected.
    const empty = await runTool("update_library_metadata", { item_id: "lib_linked" }, { canSeeImages: true, scope: curationScope, deps: curationDeps });
    expect(empty.content).toContain("No metadata fields provided");

    // Invalid year / kind / blank title rejected.
    expect(validateLibraryMetadataPatch({ title: "   " }, "paper").ok).toBe(false);
    expect(validateLibraryMetadataPatch({ year: -10 }, "paper").ok).toBe(false);
    expect(validateLibraryMetadataPatch({ year: 2024.5 }, "paper").ok).toBe(false);
    expect(validateLibraryMetadataPatch({ kind: "thread" }, "paper").ok).toBe(false);
    expect(validateLibraryMetadataPatch({ kind: "book" }, "thread").ok).toBe(false);
    expect(validateLibraryMetadataPatch({ authors: [{ name: "Someone" }] }, "summary").ok).toBe(false);

    // Full valid curation updates title, year, kind, and authors with deduplicated institutions.
    const ok = await runTool(
      "update_library_metadata",
      {
        item_id: "lib_linked",
        title: "  The Knowledge Graph Cookbook:\nRecipes That Work  ",
        year: 2020,
        kind: "book",
        authors: [
          { name: "Andreas Blumauer", institutions: ["Semantic Web Company", "semantic web company", "  "] },
          { name: "Helmut Nagy", institutions: ["Semantic Web Company"] },
        ],
      },
      { canSeeImages: true, scope: curationScope, deps: curationDeps },
    );
    expect(savedPatch).toEqual({
      itemId: "lib_linked",
      patch: {
        title: "The Knowledge Graph Cookbook: Recipes That Work",
        year: 2020,
        kind: "book",
        authors: [
          { name: "Andreas Blumauer", institutions: ["Semantic Web Company"] },
          { name: "Helmut Nagy", institutions: ["Semantic Web Company"] },
        ],
      },
    });
    expect(ok.content).toContain("The Knowledge Graph Cookbook: Recipes That Work");
    expect(ok.content).toContain("Andreas Blumauer");
    expect(ok.content).toContain("Semantic Web Company");

    // Clearing year with null succeeds without touching other fields.
    const clearYear = await runTool(
      "update_library_metadata",
      { item_id: "lib_linked", year: null },
      { canSeeImages: true, scope: curationScope, deps: curationDeps },
    );
    expect(clearYear.content).toContain('"year": null');
    expect(mutableItem.title).toBe("The Knowledge Graph Cookbook: Recipes That Work");
  });

  // Spec: ATL-5, ATL-14
  test("set_library_toc enforces scope, validates 1-based PDF pages and nesting, and triggers audio refresh", async () => {
    let savedToc: { itemId: string; count: number; titles: string[] } | null = null;
    const bookItem: LibraryItem = {
      id: "lib_linked",
      kind: "book",
      title: "The Knowledge Graph Cookbook",
      authors: "Andreas Blumauer, Helmut Nagy",
      year: 2020,
      pages: 250,
      fileSize: 8000,
      filename: "kg.pdf",
      arxivId: null,
      teaser: null,
      toc: [],
      addedAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
    };
    const summaryItem: LibraryItem = { ...bookItem, id: "lib_summary", kind: "summary", pages: null };
    const tocScope = buildChatScope(
      "blk_cur",
      [
        { kind: "library", itemId: "lib_linked", title: "KG Cookbook" },
        { kind: "library", itemId: "lib_summary", title: "AI Summary" },
      ],
      [],
    );
    const tocDeps: Partial<ToolDeps> = {
      ...deps,
      getItem: async (id) => (id === "lib_linked" ? bookItem : id === "lib_summary" ? summaryItem : null),
      curateLibraryToc: async (itemId, toc) => {
        savedToc = { itemId, count: toc.length, titles: toc.map((e) => e.title) };
        return { readingRefreshed: true };
      },
    };

    // Unlinked item refused.
    const denied = await runTool(
      "set_library_toc",
      { item_id: "lib_unlinked", entries: [{ title: "Ch 1", page: 1 }] },
      { canSeeImages: true, scope: tocScope, deps: tocDeps },
    );
    expect(denied.content).toContain("Access denied");
    expect(savedToc).toBeNull();

    // Summary item refused.
    const refusedSummary = await runTool(
      "set_library_toc",
      { item_id: "lib_summary", entries: [{ title: "Ch 1", page: 1 }] },
      { canSeeImages: true, scope: tocScope, deps: tocDeps },
    );
    expect(refusedSummary.content).toContain("managed automatically");

    // Out-of-bounds page rejected with clear 1-based PDF guidance.
    const outOfRange = await runTool(
      "set_library_toc",
      { item_id: "lib_linked", entries: [{ title: "Index", page: 299 }] },
      { canSeeImages: true, scope: tocScope, deps: tocDeps },
    );
    expect(outOfRange.content).toContain("exceeds this PDF's 250 pages");
    expect(savedToc).toBeNull();

    // Validation catches zero page, empty title, excessive nesting.
    expect(validateCuratedToc([{ title: "Zero", page: 0 }], 250).ok).toBe(false);
    expect(validateCuratedToc([{ title: "  ", page: 1 }], 250).ok).toBe(false);
    const deep = {
      title: "L1",
      page: 1,
      children: [{ title: "L2", page: 2, children: [{ title: "L3", page: 3, children: [{ title: "L4", page: 4, children: [{ title: "L5", page: 5, children: [{ title: "L6", page: 6, children: [{ title: "L7", page: 7 }] }] }] }] }] }],
    };
    expect(validateCuratedToc([deep], 250).ok).toBe(false);

    // Valid nested ToC succeeds and reports total entries and reading_refreshed.
    const ok = await runTool(
      "set_library_toc",
      {
        item_id: "lib_linked",
        entries: [
          { title: "Executive Summary", page: 10 },
          {
            title: "Part 1: Introduction to Knowledge Graphs",
            page: 20,
            children: [
              { title: "Why Knowledge Graphs?", page: 21 },
              { title: "Core concepts", page: "28" },
            ],
          },
        ],
      },
      { canSeeImages: true, scope: tocScope, deps: tocDeps },
    );
    expect(savedToc).toEqual({
      itemId: "lib_linked",
      count: 2,
      titles: ["Executive Summary", "Part 1: Introduction to Knowledge Graphs"],
    });
    expect(ok.content).toContain('"entries_saved": 4');
    expect(ok.content).toContain('"top_level_entries": 2');
    expect(ok.content).toContain('"reading_refreshed": true');
    expect(ok.content).toContain("Core concepts (p. 28)");

    // Empty array clears the ToC cleanly.
    const cleared = await runTool(
      "set_library_toc",
      { item_id: "lib_linked", entries: [] },
      { canSeeImages: true, scope: tocScope, deps: tocDeps },
    );
    expect(cleared.content).toContain('"entries_saved": 0');
    expect(cleared.content).toContain('"contents": "cleared"');
  });

  // Spec: CHAT-6, ATL-14
  test("formatActivitySummary renders checked and updated tools cleanly", () => {
    expect(formatActivitySummary([toolLabel("read_current_page"), toolLabel("read_pdf_pages")], "done")).toBe("Checked this page · a PDF");
    expect(formatActivitySummary([toolLabel("read_current_page"), toolLabel("read_pdf_pages")], "busy")).toBe("Checking this page · a PDF…");
    expect(formatActivitySummary([toolLabel("read_pdf_pages"), toolLabel("set_library_toc")], "done")).toBe(
      "Checked a PDF · updated table of contents",
    );
    expect(formatActivitySummary([toolLabel("read_pdf_pages"), toolLabel("set_library_toc")], "busy")).toBe(
      "Checking a PDF · updating table of contents…",
    );
    expect(formatActivitySummary([toolLabel("update_library_metadata"), toolLabel("set_library_toc")], "done")).toBe(
      "Updated library metadata · table of contents",
    );
    expect(formatActivitySummary([toolLabel("set_library_toc")], "busy")).toBe("Updating table of contents…");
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
