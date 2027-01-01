import { describe, expect, test } from "bun:test";
import { computeLayout, LAYOUT, SPLIT_CHAT_MIN_WIDTH, THREE_PANE_MIN_WIDTH } from "../src/lib/layout";

describe("unified responsive layout width-budget solver", () => {
  // Spec: CHAT-3
  test("never squeezes <main> below minMainWithChat across every viewport width from 320px to 2000px", () => {
    for (const desiredChatWidth of [200, LAYOUT.chatPaneDefault, 600, 1200]) {
      for (let vw = 320; vw <= 2000; vw++) {
        const closed = computeLayout(vw, { chatPaneOpen: false, desiredChatWidth });
        expect(closed.chatPaneMode).toBe("none");
        expect(closed.chatPaneWidth).toBe(0);
        const closedSidebar = closed.sidebarMode === "pinned" ? LAYOUT.sidebarWidth : 0;
        expect(closedSidebar + closed.mainWidth).toBe(vw);
        if (closed.tocMode === "pinned") {
          expect(closed.mainWidth).toBeGreaterThanOrEqual(LAYOUT.minMainWithToc);
        }

        const open = computeLayout(vw, { chatPaneOpen: true, desiredChatWidth });
        if (open.chatPaneMode === "side") {
          const openSidebar = open.sidebarMode === "pinned" ? LAYOUT.sidebarWidth : 0;
          expect(open.mainWidth).toBeGreaterThanOrEqual(LAYOUT.minMainWithChat);
          expect(open.chatPaneWidth).toBeGreaterThanOrEqual(LAYOUT.chatPaneMin);
          expect(open.chatPaneWidth).toBeLessThanOrEqual(LAYOUT.chatPaneMax);
          expect(openSidebar + open.mainWidth + open.chatPaneWidth).toBe(vw);
          if (vw < THREE_PANE_MIN_WIDTH) {
            expect(open.sidebarMode).toBe("drawer");
          }
        } else {
          expect(open.chatPaneMode).toBe("overlay");
          expect(vw).toBeLessThan(SPLIT_CHAT_MIN_WIDTH);
        }
        if (open.tocMode === "pinned") {
          expect(open.mainWidth).toBeGreaterThanOrEqual(LAYOUT.minMainWithToc);
        }
      }
    }
  });

  test("collapses sidebar to drawer at 980px when a chat is opened side by side so <main> keeps 560px", () => {
    const before = computeLayout(980, { chatPaneOpen: false });
    expect(before.sidebarMode).toBe("pinned");
    expect(before.canSplitChat).toBe(true);
    expect(before.mainWidth).toBe(980 - LAYOUT.sidebarWidth);

    const split = computeLayout(980, { chatPaneOpen: true });
    expect(split.sidebarMode).toBe("drawer");
    expect(split.chatPaneMode).toBe("side");
    expect(split.chatPaneWidth).toBe(LAYOUT.chatPaneDefault);
    expect(split.mainWidth).toBe(980 - LAYOUT.chatPaneDefault);
    expect(split.mainWidth).toBeGreaterThanOrEqual(LAYOUT.minMainWithChat);
    expect(split.tocMode).toBe("overlay");
  });

  test("pins all three panes once viewport reaches THREE_PANE_MIN_WIDTH (1124px) and clamps chat width", () => {
    const atEdge = computeLayout(THREE_PANE_MIN_WIDTH, { chatPaneOpen: true, desiredChatWidth: 500 });
    expect(atEdge.sidebarMode).toBe("pinned");
    expect(atEdge.chatPaneMode).toBe("side");
    expect(atEdge.chatPaneWidth).toBe(LAYOUT.chatPaneMin);
    expect(atEdge.mainWidth).toBe(LAYOUT.minMainWithChat);

    const laptop = computeLayout(1360, { chatPaneOpen: true });
    expect(laptop.sidebarMode).toBe("pinned");
    expect(laptop.chatPaneMode).toBe("side");
    expect(laptop.chatPaneWidth).toBe(LAYOUT.chatPaneDefault);
    expect(laptop.mainWidth).toBe(1360 - LAYOUT.sidebarWidth - LAYOUT.chatPaneDefault);
    expect(laptop.tocMode).toBe("overlay");

    const desktop = computeLayout(1500, { chatPaneOpen: true });
    expect(desktop.mainWidth).toBe(1500 - LAYOUT.sidebarWidth - LAYOUT.chatPaneDefault);
    expect(desktop.tocMode).toBe("pinned");
  });

  test("uses full-screen chat expansion below SPLIT_CHAT_MIN_WIDTH", () => {
    const narrow = computeLayout(SPLIT_CHAT_MIN_WIDTH - 1, { chatPaneOpen: true });
    expect(narrow.canSplitChat).toBe(false);
    expect(narrow.chatPaneMode).toBe("overlay");
  });

  // Spec: APP-20
  test("a sidebar put away is a drawer at every width, and its width goes to <main>", () => {
    for (const vw of [900, 1200, 1600]) {
      const pinned = computeLayout(vw, { chatPaneOpen: false });
      const away = computeLayout(vw, { chatPaneOpen: false, sidebarAway: true });
      expect(pinned.sidebarMode).toBe("pinned");
      expect(away.sidebarMode).toBe("drawer");
      expect(away.mainWidth).toBe(vw);
    }
    const withChat = computeLayout(1500, { chatPaneOpen: true, sidebarAway: true });
    expect(withChat.sidebarMode).toBe("drawer");
    expect(withChat.mainWidth + withChat.chatPaneWidth).toBe(1500);
  });

  // Spec: APP-23
  test("split tab groups require enough main width and collapse the sidebar to a drawer on medium screens", () => {
    expect(computeLayout(640, { chatPaneOpen: false }).canSplitTabs).toBe(false);
    expect(computeLayout(1280, { chatPaneOpen: false }).canSplitTabs).toBe(true);

    // At 900px, pinning the 264px sidebar leaves 636px (< 720px), so opening split tabs moves the sidebar to its drawer.
    const unsplit900 = computeLayout(900, { chatPaneOpen: false, splitTabsOpen: false });
    const split900 = computeLayout(900, { chatPaneOpen: false, splitTabsOpen: true });
    expect(unsplit900.sidebarMode).toBe("pinned");
    expect(split900.canSplitTabs).toBe(true);
    expect(split900.sidebarMode).toBe("drawer");
    expect(split900.mainWidth).toBe(900);
  });
});
