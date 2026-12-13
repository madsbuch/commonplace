import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import {
  ASSISTANT_ACTIONS,
  BOOK_TOPICS,
  SYSTEM_PROMPT,
  answeringElsewhereUntil,
  awaitsAnswer,
  compactTranscript,
  detectPageChanges,
  diffPageMarkdown,
  forStorage,
  formatPageChangeNote,
  lastCurrentPageRead,
  PICTURE_GONE,
  systemMessages,
  transcriptToUi,
} from "../src/lib/assistant";
import { TOOLS, PDF_PAGES_PER_READ } from "../src/lib/assistantTools";
import { ROUTES, viewOfPath } from "../src/lib/currentView";
import { flushOpenEditor, registerEditor, registerTitleFlusher } from "../src/lib/editorBridge";
import { SCREENSHOT_WIDTH } from "../src/lib/lookup";
import { splitTypeIds } from "../src/lib/ids";
import { foldToolCalls } from "../src/lib/openrouter";
import { DEFAULT_ASSISTANT_MODEL } from "../src/lib/settings";
import { parseJson, parseTranscript, type TranscriptMessage } from "../src/lib/schemas";

const SPEC = join(import.meta.dir, "..", ".spec");

function specValue(item: string, id: string): unknown {
  const parsed = z
    .object({ values: z.array(z.object({ id: z.string(), value: z.unknown() })).optional() })
    .parse(parseJson(readFileSync(join(SPEC, item), "utf8")));
  return parsed.values?.find((v) => v.id === id)?.value;
}

describe("the assistant follows the spec's named values", () => {
  // Spec: AST-3
  test("its ways of helping are exactly `assistant.actions`", () => {
    const spec = z.array(z.string()).parse(specValue("assistant/index.json", "assistant.actions"));
    expect(ASSISTANT_ACTIONS.map((a) => a.spec)).toEqual(spec);
  });

  test("its topics are `book.topics`", () => {
    expect([...BOOK_TOPICS]).toEqual(z.array(z.string()).parse(specValue("book/index.json", "book.topics")));
  });

  // Spec: ATL-3
  test("a PDF read is capped at `assistant.pdf-pages-per-read`", () => {
    expect(PDF_PAGES_PER_READ).toBe(z.number().parse(specValue("assistant/tools.json", "assistant.pdf-pages-per-read")));
  });

  test("the default model is a text model id", () => {
    expect(DEFAULT_ASSISTANT_MODEL).toMatch(/^[a-z0-9-]+\/[a-z0-9.-]+$/);
  });
});

describe("what the model is told", () => {
  // Spec: AST-2, ATL-1, ATL-5, ATL-11, ATL-14, MEM-1
  test("it never writes the book, can't change notes, is strictly scoped, can curate linked metadata, and keeps only its memory", () => {
    expect(SYSTEM_PROMPT).toContain("never write text for the book");
    expect(SYSTEM_PROMPT).toContain("cannot change the author's book or notes");
    expect(SYSTEM_PROMPT).toContain("read_current_page");
    expect(SYSTEM_PROMPT).toContain("view_pdf_page");
    expect(SYSTEM_PROMPT).toContain("search_linked_library");
    expect(SYSTEM_PROMPT).toContain("update_library_metadata");
    expect(SYSTEM_PROMPT).toContain("set_library_toc");
    expect(SYSTEM_PROMPT).toContain("1-based PDF page number");
    const [, memory] = systemMessages("- [memory_1] (preference) Be blunt.");
    expect(memory?.content).toContain("Be blunt.");
  });

  // Spec: ATL-5, ATL-12, ATL-14
  test("no tool writes to the book or deletes library items (only linked metadata curation, chat title, and assistant memory)", () => {
    const writers = TOOLS.map((t) => t.name).filter((n) => /^(add|create|update|delete|remove|set|write|move|rename|edit|save)/.test(n));
    expect(writers).toEqual(["update_library_metadata", "set_library_toc", "set_chat_title", "update_memory"]);
  });
});

const call = (name: string, id = "c1") => ({ id, type: "function" as const, function: { name, arguments: "{}" } });

describe("transcripts", () => {
  const t: TranscriptMessage[] = [
    { role: "user", content: "Ask me questions…", action: "questions" },
    { role: "assistant", content: "Let me look.", tool_calls: [call("read_current_page")] },
    { role: "tool", tool_call_id: "c1", content: "x".repeat(2000) },
    { role: "assistant", content: "1. Why?" },
    { role: "user", content: "Because.", refs: [{ kind: "library", itemId: "lib_1", title: "Paper A" }] },
  ];

  // Spec: CHAT-6, CHAT-9
  test("tool use folds into one activity row and user refs are preserved for display", () => {
    const ui = transcriptToUi(t, (n) => (n === "read_current_page" ? "this page" : n));
    expect(ui.map((i) => i.kind)).toEqual(["user", "activity", "message", "user"]);
    expect(ui[0]).toEqual({ kind: "user", text: "Ask me questions…", action: "Ask questions", refs: [] });
    expect(ui[1]).toEqual({ kind: "activity", tools: ["this page"], notes: ["Let me look."] });
    expect(ui[3]).toEqual({ kind: "user", text: "Because.", action: null, refs: [{ kind: "library", itemId: "lib_1", title: "Paper A" }] });
  });

  // Spec: CHAT-4, CHAT-5
  test("an unanswered last question, and how long another device may be answering it", () => {
    expect(awaitsAnswer(t)).toBe(true);
    expect(awaitsAnswer(t.slice(0, 4))).toBe(false);
    expect(answeringElsewhereUntil("1767225600000.000001")).toBe(1767225600000 + 10 * 60_000);
    expect(answeringElsewhereUntil("nonsense")).toBe(0);
  });

  test("long tool results from earlier turns are shortened clearly without misleading the model", () => {
    const c = compactTranscript(t);
    const tool = c[2];
    expect(tool?.role === "tool" && tool.content.length < 400).toBe(true);
    expect(tool?.role === "tool" && tool.content.includes("you saw the full text then")).toBe(true);
    const lastUser = c[4];
    expect(lastUser?.role === "user" && lastUser.content.includes("Paper A (lib_1)")).toBe(true);
  });

  test("live page edits after an earlier read are detected and diffed, then clear after re-read", () => {
    const before = [
      "# Proof sketch",
      "",
      "Line one stays.",
      "Line two stays.",
      "Line three stays.",
      "Old claim: every function halts.",
      "Line five stays.",
      "Line six stays.",
      "![Sketch](image:blk_img_1)",
    ].join("\n");
    const after = [
      "# Proof sketch",
      "",
      "Line one stays.",
      "Line two stays.",
      "Line three stays.",
      "Revised claim: only total functions halt.",
      "Line five stays.",
      "Line six stays.",
      "![Sketch](image:blk_img_1)",
    ].join("\n");

    const turn1: TranscriptMessage[] = [
      { role: "user", content: "Check my proof" },
      { role: "assistant", content: null, tool_calls: [call("read_current_page", "c_read_1"), call("view_image", "c_img_1")] },
      { role: "tool", tool_call_id: "c_read_1", content: before },
      { role: "tool", tool_call_id: "c_img_1", content: JSON.stringify({ block_id: "blk_img_1", image_id: "img_v1", caption: "Sketch" }) },
      { role: "assistant", content: "Not every function halts." },
      { role: "user", content: "Try reading again" },
    ];

    expect(lastCurrentPageRead(turn1)).toEqual({ content: before, inCurrentTurn: false });
    expect(diffPageMarkdown(before, before)).toBeNull();
    expect(detectPageChanges(turn1, before, [{ blockId: "blk_img_1", imageId: "img_v1", caption: "Sketch" }])).toBeNull();

    // Text edit + replaced image with the same block id.
    const changes = detectPageChanges(turn1, after, [{ blockId: "blk_img_1", imageId: "img_v2", caption: "Sketch" }]);
    expect(changes).not.toBeNull();
    expect(changes?.diff).toContain("- Old claim: every function halts.");
    expect(changes?.diff).toContain("+ Revised claim: only total functions halt.");
    expect(changes?.replacedImages).toEqual([{ blockId: "blk_img_1", imageId: "img_v2", caption: "Sketch" }]);

    const note = changes ? formatPageChangeNote(changes) : "";
    expect(note).toContain("the author edited this page");
    expect(note).toContain("blk_img_1");
    expect(note).toContain("view_image");

    // Once the model re-reads the page and views the new image in Round 0, Round 1 sees no stale diff.
    const afterReread: TranscriptMessage[] = [
      ...turn1,
      { role: "assistant", content: null, tool_calls: [call("read_current_page", "c_read_2"), call("view_image", "c_img_2")] },
      { role: "tool", tool_call_id: "c_read_2", content: after },
      { role: "tool", tool_call_id: "c_img_2", content: JSON.stringify({ block_id: "blk_img_1", image_id: "img_v2", caption: "Sketch" }) },
    ];
    expect(lastCurrentPageRead(afterReread)?.inCurrentTurn).toBe(true);
    expect(detectPageChanges(afterReread, after, [{ blockId: "blk_img_1", imageId: "img_v2", caption: "Sketch" }])).toBeNull();
  });

  test("flushOpenEditor flushes both pending title edits and editor blocks", async () => {
    const flushed: string[] = [];
    const unregTitle = registerTitleFlusher({
      pageId: "blk_page_1",
      flush: async () => {
        flushed.push("title");
      },
    });
    const unregEditor = registerEditor({
      pageId: "blk_page_1",
      flush: async () => {
        flushed.push("body");
      },
      moveBlockOut: async () => undefined,
    });
    try {
      await flushOpenEditor();
      expect(flushed.sort()).toEqual(["body", "title"]);
    } finally {
      unregTitle();
      unregEditor();
    }
  });

  // Spec: CHAT-1
  test("a stored transcript reads back, and a corrupt one reads as nothing", () => {
    expect(parseTranscript(JSON.stringify(t))).toEqual(t);
    expect(parseTranscript('[{"role":"robot"}]')).toBeNull();
  });

  test("tool calls are assembled from their streamed pieces", () => {
    let calls = foldToolCalls([], { choices: [{ delta: { tool_calls: [{ index: 0, id: "a", function: { name: "read_", arguments: '{"page' } }] } }] });
    calls = foldToolCalls(calls, { choices: [{ delta: { tool_calls: [{ index: 0, function: { name: "page", arguments: '_id":"x"}' } }] } }] });
    expect(calls).toEqual([{ id: "a", type: "function", function: { name: "read_page", arguments: '{"page_id":"x"}' } }]);
  });
});

describe("ids and the screen", () => {
  // Spec: CHAT-7
  test("ids in a message are found, not inside longer words", () => {
    const id = "lib_01h455vb4pex5vsknk084sn02q";
    expect(splitTypeIds(`See ${id}, and blk_01h455vb4pex5vsknk084sn02q.`)).toEqual([
      "See ",
      { id },
      ", and ",
      { id: "blk_01h455vb4pex5vsknk084sn02q" },
      ".",
    ]);
    expect(splitTypeIds(`x${id}`)).toEqual([`x${id}`]);
  });

  // Spec: APP-10
  test("the address says what's on screen", () => {
    expect(viewOfPath("/page/blk_1")).toEqual({ kind: "page", id: "blk_1" });
    expect(viewOfPath("/page/blk_1/history")).toEqual({ kind: "page-history", id: "blk_1" });
    expect(viewOfPath("/library/lib_1")).toEqual({ kind: "library-item", id: "lib_1" });
    expect(viewOfPath("/library/people/person_1")).toEqual({ kind: "person", id: "person_1" });
    expect(viewOfPath("/library/institutions/institution_1")).toEqual({ kind: "institution", id: "institution_1" });
    expect(viewOfPath("/library?tab=people")).toEqual({ kind: "library", id: null });
    expect(viewOfPath("/chats/chat_1")).toEqual({ kind: "chat", id: "chat_1" });
    expect(viewOfPath("/")).toEqual({ kind: "home", id: null });
  });
});

describe("rendered PDF page images", () => {
  const shot: TranscriptMessage[] = [
    { role: "user", content: "What's in figure 2?" },
    { role: "assistant", content: null, tool_calls: [call("view_pdf_page")] },
    { role: "tool", tool_call_id: "c1", content: '{"item_id":"lib_1","page":2}' },
    { role: "user", content: "Rendered image of PDF page 2 of lib_1, for view_pdf_page.", attachment: "screenshot", image: "data:image/jpeg;base64,AAAA" },
  ];

  // Spec: ATL-7, ATL-11
  test("are never stored, only their place", () => {
    const kept = forStorage(shot);
    expect(JSON.stringify(kept)).not.toContain("base64");
    expect(kept[3]).toEqual({
      role: "user",
      content: "Rendered image of PDF page 2 of lib_1, for view_pdf_page.",
      attachment: "screenshot",
    });
    expect(compactTranscript(kept)[3]?.content).toBe(PICTURE_GONE);
  });

  test("aren't the author's message: the question still waits, and the thread doesn't show them", () => {
    expect(awaitsAnswer(shot)).toBe(true);
    expect(transcriptToUi(shot, (n) => n).map((i) => i.kind)).toEqual(["user", "activity"]);
  });

  // Spec: ATL-8
  test("are at most `assistant.screenshot-width` wide", () => {
    expect(`${SCREENSHOT_WIDTH}px`).toBe(z.string().parse(specValue("assistant/tools.json", "assistant.screenshot-width")));
  });
});

describe("the address", () => {
  // Spec: APP-10
  test("every route the app has is documented in ROUTES", () => {
    const router = readFileSync(join(import.meta.dir, "..", "src", "router.tsx"), "utf8");
    const paths = [...router.matchAll(/path: "([^"]+)"/g)].map((m) => (m[1] ?? "").replace(/:\w+/g, "<>"));
    const explained = ROUTES.map((r) => r.address.replace(/<[^>]+>/g, "<>"));
    expect(paths.filter((p) => !explained.includes(p))).toEqual([]);
  });
});
