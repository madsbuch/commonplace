// Spec: APP-21, APP-22, HOME-1
import { describe, expect, test } from "bun:test";
import { parseSavedTabsJson } from "../src/lib/schemas";
import { DEVICE_SETTING_KEYS, SETTING_KEYS } from "../src/lib/settings";
import {
  activeTabOf,
  closeTabModel,
  createTabState,
  isInternalHref,
  isNewTabEvent,
  jumpToTabNumberModel,
  openInNewTabModel,
  openNewHomeTabModel,
  resolveTabTitles,
  screenKeyOf,
  stepTabModel,
  switchTabModel,
  syncActiveAddressModel,
} from "../src/lib/tabsModel";

describe("tabs model", () => {
  test("open_tabs is registered as a device-only setting and parsed strictly", () => {
    expect(DEVICE_SETTING_KEYS.has(SETTING_KEYS.openTabs)).toBe(true);
    expect(parseSavedTabsJson(null)).toBeNull();
    expect(parseSavedTabsJson("not-json")).toBeNull();
    expect(parseSavedTabsJson(JSON.stringify({ tabs: "wrong", activeId: "t1" }))).toBeNull();
    expect(
      parseSavedTabsJson(
        JSON.stringify({
          tabs: [
            { id: "t1", address: "/page/blk_1#blk_2" },
            { id: "t2", address: "/library/lib_1#page=3" },
          ],
          activeId: "t2",
        }),
      ),
    ).toEqual({
      tabs: [
        { id: "t1", address: "/page/blk_1#blk_2" },
        { id: "t2", address: "/library/lib_1#page=3" },
      ],
      activeId: "t2",
    });
  });

  test("identifies internal links and new-tab click/key modifiers without colliding with Alt shortcuts", () => {
    expect(isInternalHref("/page/blk_1#blk_2")).toBe(true);
    expect(isInternalHref("/library/lib_1")).toBe(true);
    expect(isInternalHref("//evil.example.com")).toBe(false);
    expect(isInternalHref("https://arxiv.org/abs/1706.03762")).toBe(false);
    expect(isInternalHref(null)).toBe(false);

    expect(isNewTabEvent({ ctrlKey: true, button: 0 })).toBe(true);
    expect(isNewTabEvent({ metaKey: true, button: 0 })).toBe(true);
    expect(isNewTabEvent({ button: 1 })).toBe(true);
    expect(isNewTabEvent({ ctrlKey: false, metaKey: false, button: 0 })).toBe(false);
    expect(isNewTabEvent({ ctrlKey: true, altKey: true, button: 0 })).toBe(false);
    expect(isNewTabEvent({ ctrlKey: true, button: 2 })).toBe(false);
  });

  test("queues background tabs in click order after the active tab and deduplicates screens", () => {
    let s = createTabState([{ id: "t1", address: "/page/blk_a" }]);
    // Queue three background tabs from t1: they appear in click order [t1, t2, t3, t4], keeping t1 active.
    s = openInNewTabModel(s, "/page/blk_b", "t2", false);
    s = openInNewTabModel(s, "/library/lib_c#page=2", "t3", false);
    s = openInNewTabModel(s, "/page/blk_d", "t4", false);
    expect(s.activeId).toBe("t1");
    expect(s.tabs.map((t) => t.address)).toEqual([
      "/page/blk_a",
      "/page/blk_b",
      "/library/lib_c#page=2",
      "/page/blk_d",
    ]);

    // Ctrl+clicking a link to an already-open screen updates its fragment without duplicating the tab.
    expect(screenKeyOf("/library/lib_c#page=2")).toBe("/library/lib_c");
    expect(screenKeyOf("/library/lib_c?view=text#sec-1")).toBe("/library/lib_c");
    s = openInNewTabModel(s, "/library/lib_c#page=9", "t5", false);
    expect(s.tabs.length).toBe(4);
    expect(s.tabs[2]).toEqual({ id: "t3", address: "/library/lib_c#page=9" });
    expect(s.activeId).toBe("t1");

    // Switching to t2 and queuing another background tab places it right after t2.
    s = switchTabModel(s, "t2");
    s = openInNewTabModel(s, "/audio", "t6", false);
    expect(s.activeId).toBe("t2");
    expect(s.tabs.map((t) => t.id)).toEqual(["t1", "t2", "t6", "t3", "t4"]);
  });

  test("preserves each tab's own scroll/query address when navigating and switching tabs", () => {
    let s = createTabState([
      { id: "t1", address: "/page/blk_a" },
      { id: "t2", address: "/library/lib_b" },
    ]);
    s = syncActiveAddressModel(s, "/page/blk_a#blk_top");
    s = switchTabModel(s, "t2");
    s = syncActiveAddressModel(s, "/library/lib_b#page=14");
    expect(s.tabs).toEqual([
      { id: "t1", address: "/page/blk_a#blk_top" },
      { id: "t2", address: "/library/lib_b#page=14" },
    ]);
    s = switchTabModel(s, "t1");
    expect(activeTabOf(s).address).toBe("/page/blk_a#blk_top");
  });

  test("supports Ctrl+T, Ctrl+Tab, Ctrl+1..9, and closing background or active tabs", () => {
    let s = createTabState([{ id: "t1", address: "/page/blk_a" }]);
    s = openNewHomeTabModel(s, "t2");
    expect(s.tabs.map((t) => t.address)).toEqual(["/page/blk_a", "/"]);
    expect(s.activeId).toBe("t2");

    s = openInNewTabModel(s, "/library", "t3", false);
    expect(s.tabs.map((t) => t.id)).toEqual(["t1", "t2", "t3"]);

    // Step forward wraps around; step backward wraps around.
    s = stepTabModel(s, 1);
    expect(s.activeId).toBe("t3");
    s = stepTabModel(s, 1);
    expect(s.activeId).toBe("t1");
    s = stepTabModel(s, -1);
    expect(s.activeId).toBe("t3");

    // Digit 1 jumps to first, digit 2 to second, digit 9 to last.
    expect(jumpToTabNumberModel(s, 1).activeId).toBe("t1");
    expect(jumpToTabNumberModel(s, 2).activeId).toBe("t2");
    expect(jumpToTabNumberModel(s, 9).activeId).toBe("t3");

    // Closing a background tab leaves the active tab untouched (`switchedTo: null`).
    const closedBg = closeTabModel(s, "t1");
    expect(closedBg.switchedTo).toBeNull();
    expect(closedBg.state.activeId).toBe("t3");
    expect(closedBg.state.tabs.map((t) => t.id)).toEqual(["t2", "t3"]);

    // Closing the active tab switches to the adjacent remaining tab, and closing the last single tab is a no-op.
    const closedActive = closeTabModel(closedBg.state, "t3");
    expect(closedActive.switchedTo).toBe("/");
    expect(closedActive.state.tabs.map((t) => t.id)).toEqual(["t2"]);
    expect(closeTabModel(closedActive.state, "t2").state.tabs.length).toBe(1);
  });

  test("resolves live titles and disambiguates duplicate page titles with their parent page", () => {
    const pageTitles = new Map([
      ["pg_studies", "Studies"],
      ["pg_work", "Work"],
      ["pg_1", "Notes"],
      ["pg_2", "Notes"],
      ["pg_3", "Model training"],
    ]);
    const parents = new Map([
      ["pg_1", "pg_studies"],
      ["pg_2", "pg_work"],
    ]);
    const titles = resolveTabTitles(
      [
        { id: "t1", address: "/" },
        { id: "t2", address: "/page/pg_1#blk_9" },
        { id: "t3", address: "/page/pg_2" },
        { id: "t4", address: "/page/pg_3/history" },
        { id: "t5", address: "/library/lib_1#page=4" },
      ],
      {
        pageTitle: (id) => pageTitles.get(id),
        parentPageTitle: (id) => {
          const p = parents.get(id);
          return p ? pageTitles.get(p) : undefined;
        },
        entityTitle: (kind, id) => (kind === "library-item" && id === "lib_1" ? "Attention Is All You Need" : undefined),
      },
    );
    expect(titles).toEqual([
      "Home",
      "Notes (Studies)",
      "Notes (Work)",
      "Model training · History",
      "Attention Is All You Need",
    ]);
  });
});
