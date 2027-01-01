// Spec: APP-21, APP-22, APP-23, HOME-1
import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Layout } from "../src/components/Layout";
import { parseSavedTabsJson } from "../src/lib/schemas";
import { DEVICE_SETTING_KEYS, SETTING_KEYS } from "../src/lib/settings";
import { closePaneTab, splitTabRight } from "../src/lib/tabs";
import {
  activeTabOf,
  clampSplitRatio,
  closeTabModel,
  closeWorkspaceTabModel,
  createTabState,
  createWorkspaceState,
  focusPaneModel,
  isInternalHref,
  isNewTabEvent,
  jumpToTabNumberModel,
  jumpWorkspaceTabNumberModel,
  moveWorkspaceTabModel,
  openInNewTabModel,
  openInWorkspaceNewTabModel,
  openNewHomeTabInWorkspaceModel,
  openNewHomeTabModel,
  replaceRightFragmentModel,
  resolveTabTitles,
  screenKeyOf,
  setSplitRatioModel,
  splitTabToEdgeModel,
  splitWorkspaceRightModel,
  stepTabModel,
  stepWorkspaceTabModel,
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

  test("splits into left and right tab groups, persists split state, and clamps divider ratio", () => {
    // Splitting when 2+ tabs are open moves the active tab into the right pane and focuses it.
    let ws = createWorkspaceState({
      tabs: [
        { id: "t1", address: "/page/pg_notes" },
        { id: "t2", address: "/library/lib_paper#page=2" },
      ],
      activeId: "t2",
    });
    const split1 = splitWorkspaceRightModel(ws, "t_home");
    ws = split1.state;
    expect(ws.focusedPane).toBe("right");
    expect(ws.left.tabs.map((t) => t.id)).toEqual(["t1"]);
    expect(ws.right?.tabs.map((t) => t.id)).toEqual(["t2"]);
    expect(split1.leftSwitchedTo).toBe("/page/pg_notes");
    expect(split1.rightSwitchedTo).toBe("/library/lib_paper#page=2");

    // Divider ratio clamps cleanly between 0.25 and 0.75.
    expect(clampSplitRatio(0.1)).toBe(0.25);
    expect(clampSplitRatio(0.92)).toBe(0.75);
    ws = setSplitRatioModel(ws, 0.42);
    expect(ws.splitRatio).toBe(0.42);

    // Saved split JSON parses strictly and restores both groups, focus, and ratio.
    const rawSaved = JSON.stringify({
      left: { tabs: ws.left.tabs, activeId: ws.left.activeId },
      right: ws.right ? { tabs: ws.right.tabs, activeId: ws.right.activeId } : null,
      focusedPane: ws.focusedPane,
      splitRatio: ws.splitRatio,
    });
    const parsed = parseSavedTabsJson(rawSaved);
    expect(parsed).not.toBeNull();
    const restored = createWorkspaceState(parsed);
    expect(restored.left.tabs).toEqual([{ id: "t1", address: "/page/pg_notes" }]);
    expect(restored.right?.tabs).toEqual([{ id: "t2", address: "/library/lib_paper#page=2" }]);
    expect(restored.focusedPane).toBe("right");
    expect(restored.splitRatio).toBe(0.42);

    // Splitting when only 1 tab is open opens Home (`/`) in the right pane.
    const single = createWorkspaceState({
      tabs: [{ id: "only", address: "/page/pg_notes" }],
      activeId: "only",
    });
    const splitSingle = splitWorkspaceRightModel(single, "t_new_right");
    expect(splitSingle.state.left.tabs).toEqual([{ id: "only", address: "/page/pg_notes" }]);
    expect(splitSingle.state.right?.tabs).toEqual([{ id: "t_new_right", address: "/" }]);
    expect(splitSingle.state.focusedPane).toBe("right");
  });

  test("deduplicates background opens across both panes, tracks right-pane scroll fragments, and scopes shortcuts to focusedPane", () => {
    let ws = createWorkspaceState({
      left: {
        tabs: [{ id: "l1", address: "/page/pg_notes" }],
        activeId: "l1",
      },
      right: {
        tabs: [
          { id: "r1", address: "/library/lib_1" },
          { id: "r2", address: "/library/lib_2" },
        ],
        activeId: "r1",
      },
      focusedPane: "right",
      splitRatio: 0.5,
    });

    // Right-pane PDF scroll fragment updates `r1` without touching `l1`.
    ws = replaceRightFragmentModel(ws, "/library/lib_1", "page=7");
    expect(ws.right?.tabs[0]?.address).toBe("/library/lib_1#page=7");

    // Ctrl+clicking a link in the left pane to `lib_2` (already open in right) updates `r2` without creating a duplicate.
    const dedup = openInWorkspaceNewTabModel(ws, "left", "/library/lib_2#page=4", "t_dup", false);
    ws = dedup.state;
    expect(ws.left.tabs.length).toBe(1);
    expect(ws.right?.tabs.map((t) => t.address)).toEqual(["/library/lib_1#page=7", "/library/lib_2#page=4"]);

    // Queueing a brand-new library item from the right pane places it after `r1` in the right pane.
    ws = openInWorkspaceNewTabModel(ws, "right", "/library/lib_3", "r3", false).state;
    expect(ws.right?.tabs.map((t) => t.id)).toEqual(["r1", "r3", "r2"]);

    // Ctrl+Tab and Ctrl+1..9 step/jump within the focused right pane only.
    const stepped = stepWorkspaceTabModel(ws, 1);
    ws = stepped.state;
    expect(stepped.pane).toBe("right");
    expect(ws.right?.activeId).toBe("r3");
    expect(ws.left.activeId).toBe("l1");

    const jumped = jumpWorkspaceTabNumberModel(ws, 9);
    ws = jumped.state;
    expect(jumped.pane).toBe("right");
    expect(ws.right?.activeId).toBe("r2");

    // Focusing left and pressing Ctrl+T opens Home in the left pane.
    ws = focusPaneModel(ws, "left");
    const homeOpened = openNewHomeTabInWorkspaceModel(ws, "l2");
    ws = homeOpened.state;
    expect(homeOpened.navigatedPane).toBe("left");
    expect(ws.left.tabs.map((t) => t.id)).toEqual(["l1", "l2"]);
    expect(ws.left.activeId).toBe("l2");
  });

  test("reorders tabs, drags tabs between panes or onto workspace edges, and collapses when a pane's last tab closes", () => {
    let ws = createWorkspaceState({
      tabs: [
        { id: "t1", address: "/page/pg_1" },
        { id: "t2", address: "/library/lib_1" },
        { id: "t3", address: "/audio" },
      ],
      activeId: "t1",
    });

    // Reorder within left tab bar: drag t3 before t2 -> [t1, t3, t2].
    ws = moveWorkspaceTabModel(ws, "left", "t3", "left", 1).state;
    expect(ws.left.tabs.map((t) => t.id)).toEqual(["t1", "t3", "t2"]);

    // Drag t2 to the left edge of the workspace -> t2 sits on the left, [t1, t3] move to the right!
    const edgeLeft = splitTabToEdgeModel(ws, "left", "t2", "left");
    ws = edgeLeft.state;
    expect(ws.left.tabs.map((t) => t.id)).toEqual(["t2"]);
    expect(ws.right?.tabs.map((t) => t.id)).toEqual(["t1", "t3"]);
    expect(ws.focusedPane).toBe("left");

    // Drag t3 from right tab bar into left tab bar at index 1 -> left: [t2, t3], right: [t1].
    const movedAcross = moveWorkspaceTabModel(ws, "right", "t3", "left", 1);
    ws = movedAcross.state;
    expect(ws.left.tabs.map((t) => t.id)).toEqual(["t2", "t3"]);
    expect(ws.right?.tabs.map((t) => t.id)).toEqual(["t1"]);

    // Closing the right pane's last tab (`t1`) collapses back to a single pane.
    const closedRightLast = closeWorkspaceTabModel(ws, "right", "t1");
    ws = closedRightLast.state;
    expect(closedRightLast.closed).toBe(true);
    expect(ws.right).toBeNull();
    expect(ws.focusedPane).toBe("left");
    expect(ws.left.tabs.map((t) => t.id)).toEqual(["t2", "t3"]);

    // Split again so left has [t2] and right has [t3], then close left's last tab (`t2`): right promotes to left!
    ws = splitTabToEdgeModel(ws, "left", "t3", "right").state;
    expect(ws.left.tabs.map((t) => t.id)).toEqual(["t2"]);
    expect(ws.right?.tabs.map((t) => t.id)).toEqual(["t3"]);
    const closedLeftLast = closeWorkspaceTabModel(ws, "left", "t2");
    expect(closedLeftLast.closed).toBe(true);
    expect(closedLeftLast.state.right).toBeNull();
    expect(closedLeftLast.state.left.tabs.map((t) => t.id)).toEqual(["t3"]);
    expect(closedLeftLast.leftSwitchedTo).toBe("/audio");
  });

  test("renders Layout in both single-pane and split-pane mode with sibling RouterProviders (never nested)", () => {
    const singleHtml = renderToStaticMarkup(createElement(Layout));
    expect(singleHtml).toContain('data-pane-id="left"');
    expect(singleHtml).not.toContain('data-pane-id="right"');

    expect(splitTabRight()).toBe(true);
    try {
      const splitHtml = renderToStaticMarkup(createElement(Layout));
      expect(splitHtml).toContain('data-pane-id="left"');
      expect(splitHtml).toContain('data-pane-id="right"');
      expect(splitHtml).toContain('class="pane-divider"');
    } finally {
      closePaneTab("right");
    }
  });
});
