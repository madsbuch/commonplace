// Drives the book in Chromium against a real SQLite database: the app in the
// Vite dev server, the Tauri side stood in for by tests/browser/fake-tauri.ts,
// whose database requests the app's own store answers (built here first).
//
//   bun run test:browser
//
// Not part of `bun test` (it needs a browser and two servers).
const { chromium } = require("playwright");
const { spawn, spawnSync } = require("node:child_process");
const { mkdtempSync, readFileSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { makeEpub } = require("./epub-fixture.cjs");

const ROOT = join(__dirname, "..", "..");
const APP = "http://localhost:1420";
const FAKE = "http://127.0.0.1:1430";

let failures = 0;
function check(what, ok, detail = "") {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}${ok || !detail ? "" : ` (${detail})`}`);
  if (!ok) failures++;
}

async function waitFor(url) {
  for (let i = 0; i < 100; i++) {
    try {
      await fetch(url);
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 200));
    }
  }
  throw new Error(`${url} never answered`);
}

const q = async (sql) => (await fetch(`${FAKE}/query`, { method: "POST", body: JSON.stringify({ sql }) })).json();

(async () => {
  // The app's store (src-tauri/src/store/) runs as a program of its own under
  // the fake Tauri side: built first, so the servers start at once.
  const built = spawnSync("cargo", ["build", "--quiet", "--manifest-path", join(ROOT, "src-tauri", "Cargo.toml"), "--features", "store-server", "--bin", "store-server"], {
    stdio: "inherit",
  });
  if (built.status !== 0) throw new Error("The store program didn't build");
  const dir = mkdtempSync(join(tmpdir(), "commonplace-check-"));
  const servers = [
    spawn("bun", ["tests/browser/fake-tauri.ts", join(dir, "book.db")], { cwd: ROOT, stdio: "ignore" }),
    spawn("bun", ["run", "dev"], { cwd: ROOT, stdio: "ignore" }),
  ];
  // A microphone that isn't one, allowed without asking: voice notes record from it.
  const browser = await chromium.launch({ args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"] });
  try {
    await waitFor(FAKE + "/query").catch(() => {});
    await waitFor(APP);
    const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
    const errors = [];
    page.on("pageerror", (e) => errors.push(process.env.CHECK_SHOTS ? `${e.message}\n${e.stack}` : e.message));
    page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
    await page.addInitScript({ path: join(__dirname, "fake-tauri-init.js") });
    /**
     * The caret at the end of a block's text, as a person puts it there: a
     * click in its text at its left edge (its middle may be maths or a link,
     * which take no caret), or past a short line's end at its right edge
     * where something else is at its left, a moment for the editor to take the click (it
     * sets the selection after the mouse, so a key pressed at once lands
     * where the click was), then End.
     */
    const caretAtEnd = async (locator, edge = "left") => {
      const box = await locator.boundingBox();
      const x = edge === "left" ? 2 : Math.max(2, (box?.width ?? 4) - 4);
      await locator.click({ position: { x, y: Math.min(12, (box?.height ?? 20) / 2) } });
      await page.waitForTimeout(200);
      await page.keyboard.press("End");
    };

    /** Opens an item's details, where its authors, what it is and what links to it are (LIB-45). */
    const openDetails = async () => {
      const button = page.locator(".library-item-bar").getByRole("button", { name: "Details" });
      await button.waitFor({ timeout: 5000 });
      if ((await button.getAttribute("aria-pressed")) !== "true") await button.click();
    };

    // Spec: PAGE-1, BOOK-7, BOOK-8, BOOK-9, BOOK-10, BOOK-11, BOOK-5
    await page.goto(APP);
    await page.getByRole("button", { name: "New page" }).first().click();
    await page.waitForURL(/\/page\//);
    const url = page.url();
    await page.locator(".page-title").fill("Simple types");
    await page.keyboard.press("Enter");
    await page.locator(".bn-editor").click();
    for (const line of ["# Introduction", "The identity has type $\\alpha \\to \\alpha$ here.", "- an item"]) {
      await page.keyboard.type(line);
      await page.keyboard.press("Enter");
    }
    await page.keyboard.press("Enter");
    await page.keyboard.type("```");
    await page.keyboard.press("Space");
    await page.keyboard.type("def id (a : α) : α := a");
    await page.waitForTimeout(1500);
    const rows = await q("SELECT type, props, content FROM blocks WHERE deleted_at IS NULL AND type != 'page' ORDER BY position");
    check("each block is its own row", rows.map((r) => r.type).join(",") === "heading,paragraph,list,code", rows.map((r) => r.type).join(","));
    check("inline maths is stored as maths", rows[1]?.content.includes('"type":"math"') && !rows[1]?.content.includes("$"), rows[1]?.content);
    check("code blocks default to Lean", JSON.parse(rows[3]?.props ?? "{}").language === "lean");
    const revs = await q("SELECT count(*) n FROM revisions");
    check("every save writes revisions", revs[0].n >= 5, String(revs[0].n));

    await page.reload();
    await page.waitForTimeout(1500);
    check("content survives a reload", (await page.locator(".bn-editor").innerText()).includes("Introduction"));
    check("maths is typeset", (await page.locator(".math-inline .katex").count()) === 1);
    check("Lean is highlighted", (await page.locator(".bn-editor pre span.shiki").count()) > 1);

    // Spec: PAGE-3, LNK-1
    await caretAtEnd(page.locator(".bn-editor h1"));
    await page.keyboard.press("Enter");
    await page.keyboard.type("/page");
    await page.waitForTimeout(400);
    await page.keyboard.press("Enter");
    await page.waitForURL((u) => u.toString() !== url);
    await page.locator(".page-title").fill("Dependent types");
    await page.locator(".bn-editor").click();
    await page.keyboard.type("See @Simple");
    await page.waitForTimeout(600);
    await page.keyboard.press("Enter");
    await page.waitForTimeout(1200);
    check("a link shows its page's title", (await page.locator(".page-link").allInnerTexts()).join() === "Simple types");
    await page.goto(url);
    // The title arrives with the page index: waited for, not raced.
    await page.locator(".page-block", { hasText: "Dependent types" }).waitFor({ timeout: 5000 }).catch(() => undefined);
    check("a subpage shows in its parent with its title", (await page.locator(".page-block").innerText()).includes("Dependent types"));

    // Spec: BLK-3
    const parent = (await q("SELECT id FROM blocks WHERE json_extract(props,'$.title') = 'Simple types'"))[0].id;
    await q(`INSERT INTO blocks (id, type, parent_id, position, props, content, created_at, updated_at)
      VALUES ('blk_00000000000000000000000000', 'diagram', '${parent}', 'a9', '{"kind":"venn"}', '[1,2]', '2026-01-01', '2026-01-01')`);
    await page.reload();
    await page.waitForTimeout(1200);
    check("an unknown block type shows a placeholder", (await page.locator(".unknown-block").count()) === 1);
    await caretAtEnd(page.locator(".bn-editor h1"));
    await page.keyboard.type(" again");
    await page.waitForTimeout(1500);
    const unknown = (await q("SELECT type, props, content, deleted_at FROM blocks WHERE id = 'blk_00000000000000000000000000'"))[0];
    check(
      "an unknown block is left exactly as stored",
      unknown.type === "diagram" && unknown.props === '{"kind":"venn"}' && unknown.content === "[1,2]" && unknown.deleted_at === null,
      JSON.stringify(unknown),
    );

    // Spec: BOOK-6
    await page.goto(url + "/history");
    await page.waitForTimeout(1200);
    const moments = await page.locator(".moments button").count();
    check("history lists the moments the page changed", moments >= 3, String(moments));
    await page.locator(".moments button").last().click();
    await page.waitForTimeout(500);
    check("the earliest moment shows the page before its blocks", (await page.locator(".history-page").innerText()).includes("empty"));

    // Spec: PAGE-4
    await page.locator(".tree-new").click();
    await page.waitForTimeout(600);
    await page.locator(".page-title").fill("Probability");
    await page.waitForTimeout(800);
    const from = await page.locator(".tree-row", { hasText: "Probability" }).boundingBox();
    const to = await page.locator(".tree-row", { hasText: "Simple types" }).first().boundingBox();
    await page.mouse.move(from.x + 60, from.y + from.height / 2);
    await page.mouse.down();
    await page.mouse.move(from.x + 60, from.y + from.height / 2 - 10, { steps: 3 });
    await page.mouse.move(to.x + 60, to.y + to.height / 2, { steps: 8 });
    await page.mouse.up();
    await page.waitForTimeout(800);
    const moved = await q(`SELECT parent_id FROM blocks WHERE json_extract(props,'$.title') = 'Probability'`);
    check("dropping a page onto another puts it inside", moved[0]?.parent_id === parent, JSON.stringify(moved));

    // Spec: BLK-4
    await page.goto(url);
    await page.waitForTimeout(1200);
    await page.locator(".bn-block-content", { hasText: "an item" }).first().hover();
    await page.waitForTimeout(300);
    await page.locator(".bn-side-menu [draggable='true']").first().dragTo(page.locator(".tree-row", { hasText: "Probability" }));
    await page.waitForTimeout(1200);
    const item = await q(`SELECT json_extract(pg.props,'$.title') AS page FROM blocks b JOIN blocks pg ON pg.id = b.parent_id WHERE b.content LIKE '%an item%'`);
    check("a block dragged onto a page in the sidebar moves there", item[0]?.page === "Probability", JSON.stringify(item));
    check("and leaves the page it came from", !(await page.locator(".bn-editor").innerText()).includes("an item"));

    // Spec: LIB-2, LIB-4, LIB-6, LIB-10, LIB-12, PPL-1, AI-3
    await q(`INSERT INTO settings (key, value) VALUES ('openrouter_api_key', 'sk-test')`);
    await fetch(`${FAKE}/fake-model`, {
      method: "POST",
      body: JSON.stringify({
        answer: {
          title: "On Computable Numbers, with an Application to the Entscheidungsproblem",
          authors: [{ name: "A. M. Turing", institutions: ["University of Cambridge"] }],
          year: 1936,
          kind: "paper",
        },
      }),
    });
    await page.goto(APP + "/library");
    await page.waitForTimeout(800);
    await page.locator("input[type=file]").setInputFiles(join(__dirname, "fixtures", "on-computable-numbers.pdf"));
    await page.waitForURL(/\/library\/lib_/, { timeout: 10000 });
    await page.waitForTimeout(2500);
    const lib = await q("SELECT i.title, i.authors, i.year, i.kind, i.pages, length(f.data) AS size FROM library_items i JOIN library_files f ON f.item_id = i.id");
    check("an uploaded PDF is in the library with its file", lib.length === 1 && lib[0].size > 1000, JSON.stringify(lib));
    check("the model's title and year are on the item", lib[0]?.title.startsWith("On Computable Numbers, with") && lib[0]?.year === 1936, JSON.stringify(lib[0]));
    const sent = await (await fetch(`${FAKE}/fake-requests`)).json();
    const ask = JSON.stringify(sent[0] ?? {});
    check("the model is asked with the first pages' text and a JSON schema", ask.includes("On Computable Numbers - page 3") && ask.includes("json_schema") && ask.includes("claude-haiku"), ask.slice(0, 200));
    const people1 = await q("SELECT p.name, i.name AS inst FROM authorships s JOIN people p ON p.id = s.person_id LEFT JOIN affiliations a ON a.authorship_id = s.id LEFT JOIN institutions i ON i.id = a.institution_id");
    check("its authors and their institutions are linked records", people1.length === 1 && people1[0].name === "A. M. Turing" && people1[0].inst === "University of Cambridge", JSON.stringify(people1));
    check("reading details is in the usage ledger", (await q("SELECT count(*) AS n FROM ai_usage WHERE feature = 'library_details'"))[0].n === 1);
    check("the PDF is drawn in the viewer", (await page.locator(".pdf-page canvas").count()) >= 1);
    check("the viewer counts its pages", (await page.locator(".pdf-toolbar").innerText()).includes("1 / 3"));
    const first = page.url();

    // Spec: PPL-2, PPL-3, PPL-4
    await fetch(`${FAKE}/fake-model`, {
      method: "POST",
      body: JSON.stringify({
        answer: {
          title: "Computing Machinery and Intelligence",
          authors: [
            { name: "Alan Turing", institutions: ["university of cambridge"] },
            { name: "Alonzo Church", institutions: ["Princeton University"] },
          ],
          year: 1950,
          kind: "paper",
        },
      }),
    });
    await page.goto(APP + "/library");
    await page.waitForTimeout(600);
    await page.locator("input[type=file]").setInputFiles(join(__dirname, "fixtures", "computing-machinery.pdf"));
    await page.waitForURL((u) => /\/library\/lib_/.test(u.toString()) && u.toString() !== first, { timeout: 10000 });
    await page.waitForTimeout(2500);
    const sent2 = JSON.stringify((await (await fetch(`${FAKE}/fake-requests`)).json())[1] ?? {});
    check("a PDF without text is sent as images of its first pages", sent2.includes("image_url") && sent2.includes("data:image/jpeg"), sent2.slice(0, 120));
    // Spec: AUD-2
    // Listening starts in the contents, so an item without sections has them too: its Beginning alone.
    if (!(await page.locator(".toc-panel").isVisible())) await page.locator(".toc-toggle").click();
    await page.waitForTimeout(300);
    const bare = await page.locator(".toc-panel .toc-entry").allInnerTexts();
    check("an item without contents still has Contents, with its Beginning to listen from", bare.length === 1 && bare[0].startsWith("Beginning") && (await page.locator(".toc-panel .toc-listen").count()) === 1, JSON.stringify(bare));
    const counts = await q("SELECT (SELECT count(*) FROM people) AS people, (SELECT count(*) FROM institutions) AS insts");
    check("a new item's authors and institutions link to existing ones", counts[0].people === 2 && counts[0].insts === 2, JSON.stringify(counts));
    await openDetails();
    await page.locator(".item-authors a", { hasText: "Turing" }).first().click();
    await page.waitForURL(/\/library\/people\//);
    await page.waitForTimeout(800);
    const personText = await page.locator(".entity-screen").innerText();
    check("a person shows everything they wrote", personText.includes("On Computable Numbers") && personText.includes("Computing Machinery"), personText.slice(0, 200));
    check("and who they wrote with, and where", personText.includes("Alonzo Church") && personText.includes("University of Cambridge"));
    await page.locator(".entity-screen a", { hasText: "University of Cambridge" }).click();
    await page.waitForURL(/\/library\/institutions\//);
    await page.waitForTimeout(800);
    const instText = await page.locator(".entity-screen").innerText();
    check("an institution shows its items and people", instText.includes("Computing Machinery") && instText.includes("Turing") && !instText.includes("Church"), instText.slice(0, 200));

    // Spec: PPL-5
    const second = (await q("SELECT id FROM library_items WHERE title = 'Computing Machinery and Intelligence'"))[0].id;
    await q(`INSERT INTO people (id, name, created_at, updated_at) VALUES ('person_00000000000000000000000000', 'Turing the Second', '2026-01-01', '2026-01-01')`);
    await q(`INSERT INTO authorships (id, item_id, person_id, position, created_at) VALUES ('authorship_00000000000000000000000000', '${second}', 'person_00000000000000000000000000', 9, '2026-01-01')`);
    await page.goto(APP + "/library/people/person_00000000000000000000000000");
    await page.waitForTimeout(800);
    await page.getByRole("button", { name: "Same person as…" }).click();
    await page.locator(".merge-box input").fill("Turing");
    await page.waitForTimeout(300);
    await page.locator(".name-picker-list button", { hasText: "A. M. Turing" }).click();
    await page.waitForTimeout(800);
    const merged = await q("SELECT merged_into FROM people WHERE id = 'person_00000000000000000000000000'");
    check("two people marked the same become one", merged[0]?.merged_into?.startsWith("person_") && page.url().includes(merged[0].merged_into), JSON.stringify(merged));
    check("the merged person's items show under the one", (await page.locator(".entity-screen").innerText()).includes("Computing Machinery"));

    // Spec: LIB-14, LIB-15, LIB-16
    await fetch(`${FAKE}/fake-model`, {
      method: "POST",
      body: JSON.stringify({ answer: { title: "On Computable Numbers, with Contents", authors: [{ name: "Alan Turing", institutions: [] }], year: 1936, kind: "paper" } }),
    });
    await page.goto(APP + "/library");
    await page.waitForTimeout(600);
    await page.locator("input[type=file]").setInputFiles(join(__dirname, "fixtures", "with-contents.pdf"));
    await page.waitForURL((u) => /\/library\/lib_/.test(u.toString()), { timeout: 10000 });
    await page.waitForTimeout(2500);
    const tocItem = (await q("SELECT id, toc FROM library_items WHERE filename = 'with-contents.pdf'"))[0];
    const stored = JSON.parse(tocItem?.toc ?? "[]");
    check(
      "the PDF's outline is kept as its contents, with pages",
      stored.length === 3 && stored[0].children.length === 2 && stored[1].page === 4 && stored[1].children[0].title === "2.1 The halting problem",
      tocItem?.toc,
    );
    if (!(await page.locator(".toc-panel").isVisible())) await page.locator(".toc-toggle").click();
    check("the contents show beside the PDF, its beginning first for listening", (await page.locator(".toc-entry").count()) === 7 && (await page.locator(".toc-entry").first().innerText()).startsWith("Beginning"));
    await page.locator(".toc-entry", { hasText: "Chapter 2: Decidability" }).click();
    await page.waitForTimeout(800);
    check("choosing an entry goes to its page", (await page.locator(".pdf-toolbar").innerText()).includes("4 / 6"));
    check("and marks it as the one being read", (await page.locator(".toc-entry.active").innerText()).includes("Chapter 2"));
    await q(`UPDATE library_items SET toc = NULL WHERE id = '${tocItem.id}'`);
    await page.reload();
    await page.waitForTimeout(2500);
    const again = (await q(`SELECT toc FROM library_items WHERE id = '${tocItem.id}'`))[0]?.toc;
    check("an item without contents gets them when its PDF is opened", JSON.parse(again ?? "[]").length === 3, again);

    // Spec: LIB-20, LIB-21
    check("a PDF opens again at the page last read on this device", (await page.locator(".pdf-toolbar").innerText()).includes("4 / 6"));
    await page.locator(".pdf-page-count").click();
    await page.getByLabel("Go to page").fill("5");
    await page.keyboard.press("Enter");
    await page.waitForTimeout(800);
    check("the author can go to a page by its number", (await page.locator(".pdf-toolbar").innerText()).includes("5 / 6"));
    // Spec: LIB-22
    check("the PDF page in view is in the address", page.url().endsWith("#page=5"), page.url());

    // Spec: LIB-18
    const zoomLabel = () => page.locator(".pdf-zoom-fit").textContent();
    const box = await page.locator(".pdf-pages").boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.keyboard.down("Control");
    await page.mouse.wheel(0, -200);
    await page.keyboard.up("Control");
    await page.waitForTimeout(400);
    check("Ctrl + wheel zooms in", /^\d+% · Fit$/.test(await zoomLabel()) && !(await zoomLabel()).startsWith("100%"), await zoomLabel());
    await page.locator(".pdf-zoom-fit").click();
    await page.waitForTimeout(300);
    check("and the zoom button fits the width again", (await zoomLabel()) === "100%");

    // On a phone
    // Spec: LIB-18, LIB-19
    await page.setViewportSize({ width: 390, height: 800 });
    await page.waitForTimeout(600);
    /** Touches on the PDF, as a finger would make them: [[x, y], …] per step, relative to its middle. */
    const touch = (steps) =>
      page.evaluate(async (steps) => {
        const el = document.querySelector(".pdf-pages");
        const r = el.getBoundingClientRect();
        const at = (i, [x, y]) => new Touch({ identifier: i, target: el, clientX: r.left + r.width / 2 + x, clientY: r.top + r.height / 2 + y });
        let before = [];
        for (const [type, points] of steps) {
          const touches = points.map((p, i) => at(i, p));
          const changed = type === "touchend" ? before : touches;
          el.dispatchEvent(new TouchEvent(type, { touches, targetTouches: touches, changedTouches: changed, bubbles: true, cancelable: true }));
          before = touches;
          await new Promise((res) => setTimeout(res, 30));
        }
      }, steps);
    const tapOnce = [["touchstart", [[0, 0]]], ["touchend", []]];
    await touch([...tapOnce, ...tapOnce]);
    await page.waitForTimeout(500);
    check("a double tap zooms in", (await zoomLabel()) === "200% · Fit", await zoomLabel());
    await touch([...tapOnce, ...tapOnce]);
    await page.waitForTimeout(500);
    check("and another fits the width again", (await zoomLabel()) === "100%", await zoomLabel());
    await touch([
      ["touchstart", [[-40, 0], [40, 0]]],
      ["touchmove", [[-60, 0], [60, 0]]],
      ["touchmove", [[-80, 0], [80, 0]]],
      ["touchend", []],
    ]);
    await page.waitForTimeout(500);
    check("two fingers spread zoom in", (await zoomLabel()) === "200% · Fit", await zoomLabel());
    await page.locator(".pdf-zoom-fit").click();
    await page.waitForTimeout(300);
    const reading = () => page.evaluate(() => document.documentElement.classList.contains("pdf-reading"));
    await page.locator(".pdf-pages").evaluate((el) => el.scrollTo(0, 0));
    await page.waitForTimeout(300);
    await page.locator(".pdf-pages").evaluate((el) => el.scrollBy(0, 300));
    await page.waitForTimeout(300);
    await page.locator(".pdf-pages").evaluate((el) => el.scrollBy(0, 300));
    await page.waitForTimeout(300);
    check("reading down on a phone puts the controls away", (await reading()) && !(await page.locator(".pdf-toolbar").isVisible()));
    check("and a small pill says the page", await page.locator(".pdf-pill").isVisible());
    await page.locator(".pdf-pages").evaluate((el) => el.scrollBy(0, -100));
    await page.waitForTimeout(300);
    check("scrolling back up brings them back", !(await reading()) && (await page.locator(".pdf-toolbar").isVisible()));
    await touch(tapOnce);
    await page.waitForTimeout(600);
    check("a tap puts them away", await reading());
    await touch(tapOnce);
    await page.waitForTimeout(600);
    check("and another brings them back", !(await reading()));
    await page.setViewportSize({ width: 1200, height: 800 });
    await page.waitForTimeout(300);

    // Spec: LIB-5, LIB-8
    await page.goto(APP + "/library/" + second);
    await page.waitForTimeout(800);
    await page.getByRole("button", { name: "Details", exact: true }).click();
    await page.locator(".library-details select").selectOption("book");
    await page.waitForTimeout(500);
    check("the author can change an item's details", (await q(`SELECT kind FROM library_items WHERE id = '${second}'`))[0]?.kind === "book");
    // Spec: APP-12
    await page.getByRole("button", { name: "More for this item" }).click();
    await page.getByRole("menuitem", { name: "Remove from the library" }).click();
    await page.getByRole("menuitem", { name: "Really remove it?" }).click();
    await page.waitForURL(/\/library$/);
    const left = await q(`SELECT (SELECT count(*) FROM library_items WHERE id = '${second}') AS items, (SELECT count(*) FROM library_files WHERE item_id = '${second}') AS files, (SELECT count(*) FROM authorships WHERE item_id = '${second}') AS ships`);
    check("removing an item removes its PDF and its authorships", left[0].items === 0 && left[0].files === 0 && left[0].ships === 0, JSON.stringify(left));

    // Spec: CHAT-1, CHAT-2, CHAT-3, CHAT-6, CHAT-7, CHAT-9, ATL-1
    const chat = (replies) => fetch(`${FAKE}/fake-chat`, { method: "POST", body: JSON.stringify({ replies }) });
    const requests = async () => (await fetch(`${FAKE}/fake-requests`)).json();
    const before = (await requests()).length;
    await chat([{ tools: [{ name: "read_current_page" }] }, { text: `It defines the identity: ${parent}.` }]);
    await page.goto(url);
    await page.waitForTimeout(1200);
    // Insert a /chat block directly in the note page.
    await caretAtEnd(page.locator(".bn-editor p").last());
    await page.keyboard.press("Enter");
    await page.keyboard.type("/chat");
    await page.waitForTimeout(400);
    await page.keyboard.press("Enter");
    await page.waitForTimeout(800);
    await page.locator(".chat-block textarea").first().fill("What is this page about?");
    await page.locator(".chat-block textarea").first().press("Enter");
    await page.waitForTimeout(2500);
    const asked = (await requests()).slice(before);
    const toolResult = JSON.stringify(asked[1]?.messages ?? []);
    check("the assistant reads the current page its chat block sits on", toolResult.includes("# Simple types"), JSON.stringify((asked[1]?.messages ?? []).filter((m) => m.role === "tool")).slice(0, 400) + ` | ${asked.length} requests`);
    check("an id in its answer shows as a chip with the title", (await page.locator(".chat-block .entity-chip").allInnerTexts()).join().includes("Simple types"));
    check("the tools it used are shown with the answer", (await page.locator(".chat-block .chat-activity").innerText()).includes("this page"));
    const chats1 = await q("SELECT id, title, messages FROM chats");
    check("the chat is kept, titled by its first question", chats1.length === 1 && chats1[0].title === "What is this page about?" && JSON.parse(chats1[0].messages).length === 4, JSON.stringify(chats1.map((c) => c.title)));

    // Spec: CHAT-3, ATL-1, ATL-3, ATL-7, ATL-11
    const libId = (await q("SELECT id FROM library_items LIMIT 1"))[0].id;
    await chat([
      { tools: [{ name: "read_pdf_pages", arguments: { item_id: libId, from_page: 2, to_page: 3 } }, { name: "view_pdf_page", arguments: { item_id: libId, page: 1 } }] },
      { text: "Done." },
    ]);
    await page.goto(APP + "/library/" + libId);
    await page.waitForTimeout(1500);
    await page.getByRole("button", { name: "Discuss" }).click();
    await page.waitForURL(/\/page\/blk_/);
    await page.waitForTimeout(1000);
    await page.locator(".chat-block textarea").first().fill("Explain this PDF.");
    await page.locator(".chat-block textarea").first().press("Enter");
    await page.waitForTimeout(2500);
    const libAsk = JSON.stringify((await requests()).slice(-1)[0]?.messages ?? []);
    check("a chat started via Discuss reads the linked PDF", libAsk.includes("page 3") && libAsk.includes("pages_in_pdf"));
    check("view_pdf_page sends a rendered image of the requested PDF page", libAsk.includes('"type":"image_url"') && libAsk.includes("data:image/jpeg"), libAsk.slice(-240));
    const chats2 = await q("SELECT id, title, messages FROM chats ORDER BY updated_at DESC LIMIT 1");
    check("rendered PDF images aren't kept in the stored chat", !chats2[0].messages.includes("data:image"));

    // Spec: MEM-1, MEM-2, MEM-3, MEM-4
    await chat([{ tools: [{ name: "remember", arguments: { kind: "preference", text: "Be blunt about weak arguments." } }] }, { text: "Noted." }]);
    await page.locator(".chat-block textarea").first().fill("Remember: be blunt about weak arguments.");
    await page.locator(".chat-block textarea").first().press("Enter");
    await page.waitForTimeout(2000);
    check("it keeps what it's asked to remember", (await q("SELECT text FROM assistant_memory"))[0]?.text === "Be blunt about weak arguments.");
    await page.goto(APP + "/memory");
    await page.waitForTimeout(800);
    check("the memory is shown on its own screen", (await page.locator(".memory-entry textarea").first().inputValue()) === "Be blunt about weak arguments.");

    // Spec: CHAT-2, CHAT-4
    await chat([{ error: "The model is having a bad day" }, { text: "Second time lucky." }]);
    const firstChatId = chats1[0].id;
    await page.goto(APP + "/chats/" + firstChatId);
    await page.waitForTimeout(800);
    check("a chat block expands to its own full-screen address and shows its thread", (await page.locator(".chat-screen .assistant-turn").count()) >= 2);
    await page.locator(".chat-screen textarea").fill("And one more thing?");
    await page.locator(".chat-screen textarea").press("Enter");
    await page.waitForTimeout(1500);
    const failedText = await page.locator(".chat-screen").innerText();
    if (process.env.CHECK_SHOTS && !failedText.includes("bad day")) await page.screenshot({ path: join(process.env.CHECK_SHOTS, "failed-turn.png") });
    check("a failed turn says so and offers a retry", failedText.includes("bad day"), failedText.slice(-300));
    await page.locator(".chat-screen .assistant-error button", { hasText: "Retry" }).click();
    await page.waitForTimeout(1500);
    check("retrying answers the question", (await page.locator(".chat-screen").innerText()).includes("Second time lucky."));

    // Spec: CHAT-1, APP-12
    await page.getByRole("button", { name: "More for this chat" }).click();
    await page.getByRole("menuitem", { name: "Delete chat" }).click();
    await page.getByRole("menuitem", { name: "Really delete this chat?" }).click();
    await page.waitForTimeout(800);
    check("a chat can be deleted, and the memory stays", (await q("SELECT count(*) AS n FROM chats"))[0].n === 1 && (await q("SELECT count(*) AS n FROM assistant_memory"))[0].n === 1);

    // Spec: APP-8
    await page.goto(APP + "/settings");
    await page.waitForTimeout(800);
    const settingsRows = await page.locator(".settings-row-title").allInnerTexts();
    check("Settings leads to the pages nested in it", ["AI and models", "Sync", "AI costs"].every((r) => settingsRows.includes(r)), settingsRows.join(", "));
    check("each row says how that part stands", (await page.locator(".settings-row", { hasText: "AI costs" }).innerText()).includes("this month"));
    check("and holds nothing but rows", (await page.locator(".ai-screen .ai-section, .ai-screen input").count()) === 0);
    check("the AI row says the key is set", (await page.locator(".settings-row", { hasText: "AI and models" }).innerText()).includes("Key set"));
    await page.locator(".settings-row", { hasText: "AI and models" }).click();
    await page.waitForURL(/\/settings\/ai$/);
    await page.getByRole("heading", { name: "AI and models" }).waitFor({ timeout: 5000 });
    const aiText = await page.locator(".ai-screen").innerText();
    check("the key and the models are a page of their own", ["OpenRouter", "Assistant model", "Library details model"].every((h) => aiText.includes(h)), aiText.slice(0, 200));
    await page.getByRole("link", { name: "← Settings" }).click();
    await page.waitForURL(/\/settings$/);
    await page.locator(".settings-row", { hasText: "AI costs" }).click();
    await page.waitForURL(/\/settings\/costs$/);
    await page.getByRole("link", { name: "← Settings" }).click();
    await page.waitForURL(/\/settings$/);
    await page.goto(APP + "/sync");
    await page.waitForURL(/\/settings\/sync$/);
    const back = await page.getByRole("link", { name: "← Settings" }).waitFor({ timeout: 5000 }).then(() => true, () => false);
    check("a nested page leads back, and the old address leads to it", back);

    // Spec: tandem.SYN-9, tandem.SYN-21, tandem.SYN-22
    await page.goto(APP + "/settings/sync");
    await page.getByRole("button", { name: "Show pairing code" }).click();
    const qrImg = page.getByRole("img", { name: "Pairing code" });
    await qrImg.waitFor({ timeout: 5000 });
    await page.addScriptTag({ path: require.resolve("jsqr") });
    const decoded = await qrImg.evaluate(async (img) => {
      await img.decode();
      // As a camera would see it: drawn small, a few pixels per module.
      const c = document.createElement("canvas");
      c.width = c.height = 300;
      const ctx = c.getContext("2d");
      ctx.fillStyle = "#fff";
      ctx.fillRect(0, 0, 300, 300);
      ctx.drawImage(img, 0, 0, 300, 300);
      const data = ctx.getImageData(0, 0, 300, 300);
      return window.jsQR(data.data, 300, 300)?.data ?? null;
    });
    check("the pairing QR code reads back as the code", decoded?.startsWith("mybook-pair:1:") && decoded.length > 300, String(decoded).slice(0, 40));
    // Spec: tandem.SYN-5, tandem.SYN-25
    await page.waitForTimeout(500);
    const announcedWithCode = (await (await fetch(`${FAKE}/fake-lan`)).json()).slice(-1)[0];
    check("the device showing a code announces it nearby, by its tag", announcedWithCode?.pair === "pairfaketag" && announcedWithCode?.book === "bookfaketag" && announcedWithCode?.port === 47832, JSON.stringify(announcedWithCode));
    await page.getByRole("button", { name: "Done" }).click();
    await page.waitForTimeout(500);
    check("and stops announcing it once the code is put away", (await (await fetch(`${FAKE}/fake-lan`)).json()).slice(-1)[0]?.pair === "");
    await page.getByRole("button", { name: "Scan code" }).click();
    await page.waitForTimeout(800);
    const camera = (await page.locator(".pairing-camera").isVisible()) || (await page.locator(".mantine-Alert-root", { hasText: "The camera" }).isVisible());
    check("a device scans with its camera, or says why it can't", camera);
    if (await page.getByRole("button", { name: "Stop scanning" }).isVisible()) await page.getByRole("button", { name: "Stop scanning" }).click();
    await page.getByLabel("Pairing code").fill(decoded ?? "");
    await page.getByRole("button", { name: "Join", exact: true }).click();
    await page.getByRole("button", { name: "Replace and join" }).waitFor({ timeout: 3000 });
    check("a device holding data asks before it joins", (await page.locator(".mantine-Alert-root").innerText()).includes("holds"));
    await page.getByRole("button", { name: "Replace and join" }).click();
    await page.getByText("Joined The other device's book").waitFor({ timeout: 3000 });
    const joins = await (await fetch(`${FAKE}/fake-joins`)).json();
    check("and then joins, replacing what it held", joins.length === 1 && joins[0].replace === true && joins[0].code === decoded, JSON.stringify(joins).slice(0, 80));

    // Spec: SYN-27
    // The other way round: this device shows a code of its own, and a device of the book scans it.
    await page.goto(APP + "/settings/sync");
    await page.getByRole("button", { name: "Show a code to scan" }).click();
    await page.getByRole("button", { name: "Replace and show code" }).waitFor({ timeout: 3000 });
    check("a device holding data asks before it shows a code asking to join", (await page.locator(".mantine-Alert-root").innerText()).includes("holds"));
    await page.getByRole("button", { name: "Replace and show code" }).click();
    const askImg = page.getByRole("img", { name: "Code asking to join" });
    await askImg.waitFor({ timeout: 5000 });
    const askSrc = await askImg.getAttribute("src");
    await page.addScriptTag({ path: require.resolve("jsqr") });
    const askCode = await askImg.evaluate(async (img) => {
      await img.decode();
      const c = document.createElement("canvas");
      c.width = c.height = 300;
      const ctx = c.getContext("2d");
      ctx.fillStyle = "#fff";
      ctx.fillRect(0, 0, 300, 300);
      ctx.drawImage(img, 0, 0, 300, 300);
      const data = ctx.getImageData(0, 0, 300, 300);
      return window.jsQR(data.data, 300, 300)?.data ?? null;
    });
    check("the code asking to join reads back as one", askCode?.startsWith("mybook-ask:1:"), String(askCode).slice(0, 40));
    await page.waitForTimeout(500);
    check("and is announced nearby, by its tag", (await (await fetch(`${FAKE}/fake-lan`)).json()).slice(-1)[0]?.pair === "pairfaketag");
    await fetch(`${FAKE}/fake-asked`, { method: "POST" });
    const joinedByScan = await page.getByText("Joined Phone's book").waitFor({ timeout: 8000 }).then(() => true, () => false);
    check(
      "once a device of the book scans it, this one has joined, a copy of what it held saved first",
      joinedByScan && (await page.getByText("/backups/before-join.db").isVisible()),
    );
    // The book's side: its webcam sees the code (a canvas of it, in place of Chromium's test pattern).
    await page.goto(APP + "/settings/sync");
    await page.getByRole("button", { name: "Scan the new device's code" }).waitFor({ timeout: 5000 });
    await page.evaluate(async (src) => {
      const img = new Image();
      img.src = src;
      await img.decode();
      const c = document.createElement("canvas");
      c.width = c.height = 400;
      // In the page (out of sight): a canvas outside it sends no frames.
      c.style.cssText = "position: fixed; left: -500px; top: 0";
      document.body.append(c);
      const ctx = c.getContext("2d");
      const draw = () => {
        ctx.fillStyle = "#fff";
        ctx.fillRect(0, 0, 400, 400);
        ctx.drawImage(img, 50, 50, 300, 300);
      };
      draw();
      setInterval(draw, 100);
      // A stream of its own each time, as a camera gives: one that's put away stops its tracks.
      navigator.mediaDevices.getUserMedia = async () => c.captureStream(10);
    }, askSrc);
    await page.getByRole("button", { name: "Scan the new device's code" }).click();
    const added = await page.getByText("Added Kitchen laptop").waitFor({ timeout: 8000 }).then(() => true, () => false);
    const letIns = await (await fetch(`${FAKE}/fake-let-in`)).json();
    check("a device of the book scans the new device's code with its webcam and lets it in", added && letIns.length === 1 && letIns[0] === askCode, JSON.stringify(letIns).slice(0, 60));

    // Spec: tandem.SYN-23, tandem.SYN-24
    await page.locator(".sync-check").getByRole("button", { name: "Check the connection" }).click();
    await page.locator(".sync-check-verdict").waitFor({ timeout: 5000 });
    const checked = await page.locator(".sync-check").innerText();
    check("checking the connection says what's in the way, and why", checked.includes("macOS is keeping Commonplace off the local network") && checked.includes("No route to host"), checked.slice(0, 300));
    check("and leads to the setting that allows it", await page.locator(".sync-check").getByRole("button", { name: "Open Local Network settings" }).isVisible());

    // Spec: SYN-29
    // A sync moving rows shows beside the device it syncs with, and in the sidebar.
    const moving = {
      peerId: "dev_phone",
      peerName: "Pocket phone",
      direction: "receiving",
      received: { rows: 120, bytes: 14_890_000 },
      sent: { rows: 0, bytes: 0 },
      rowsLeft: 300,
      message: { done: 12 * 1024 * 1024, total: 48 * 1024 * 1024 },
    };
    await fetch(`${FAKE}/fake-transfer`, { method: "POST", body: JSON.stringify({ transfer: moving }) });
    await page.goto(APP + "/settings/sync");
    const transferShown = await page.locator(".sync-transfer").waitFor({ timeout: 5000 }).then(() => true, () => false);
    const transferText = transferShown ? await page.locator(".sync-transfer").innerText() : "";
    check(
      "a sync moving rows says which way, how much, and how far along a large file is",
      transferText.includes("Receiving · 120 changes, 14 MB · about 300 left") && transferText.includes("This part: 12 MB of 48 MB"),
      transferText,
    );
    const sidebarSync = await page.locator(".sidebar-sync").innerText();
    check("and the sidebar says so while it lasts", sidebarSync.includes("Receiving from Pocket phone · 14 MB"), sidebarSync);
    await fetch(`${FAKE}/fake-transfer`, { method: "POST", body: JSON.stringify({ transfer: null }) });

    // Spec: APP-10, APP-11, LIB-22
    await page.goto(`${APP}/library/${tocItem.id}#page=3`);
    await page.waitForTimeout(2500);
    check("an address with a PDF page opens the PDF there", (await page.locator(".pdf-toolbar").innerText()).includes("3 / 6"));
    await page.goto(APP + "/library");
    await page.waitForTimeout(800);
    await page.locator(".library-search").fill("contents");
    await page.locator(".library-filters [role=tab]", { hasText: "Papers" }).click();
    await page.waitForTimeout(400);
    check("the library's search and kind are in the address", /[?&]q=contents/.test(page.url()) && /[?&]kind=paper/.test(page.url()), page.url());
    await page.reload();
    await page.waitForTimeout(1000);
    check("and opening it searches and filters again", (await page.locator(".library-search").inputValue()) === "contents" && (await page.locator(".library-filters [aria-selected=true]").innerText()).startsWith("Paper"));
    await page.locator(".library-list a, .library-item-row a, a[href^='/library/lib_']", { hasText: "With Contents" }).first().click();
    await page.waitForURL(/\/library\/lib_/);
    await page.waitForTimeout(2000);
    await page.locator(".pdf-pages").evaluate((el) => el.scrollBy(0, 2500));
    await page.waitForTimeout(800);
    check("scrolling the PDF keeps the address current", /#page=[2-6]$/.test(page.url()), page.url());
    await page.goBack();
    await page.waitForTimeout(600);
    check("and going back leaves the PDF, not the page before", /\/library\?/.test(page.url()), page.url());

    // Spec: APP-10
    await page.goto(url + "/history");
    await page.waitForTimeout(1200);
    await page.locator(".moments button").last().click();
    await page.waitForTimeout(400);
    check("the moment the history shows is in the address", page.url().includes("?at="), page.url());
    await page.reload();
    await page.waitForTimeout(1200);
    check("and opening it shows that moment", await page.locator(".moments button").last().evaluate((b) => b.classList.contains("active")));
    await page.goto(APP + "/settings/costs");
    await page.getByRole("radio", { name: "Last 90 days" }).click();
    await page.waitForTimeout(300);
    await page.reload();
    await page.waitForTimeout(800);
    check("the costs' range is in the address", page.url().endsWith("?range=90d") && (await page.getByRole("radio", { name: "Last 90 days" }).getAttribute("aria-checked")) === "true", page.url());

    // Spec: PAGE-6
    await page.goto(url);
    await page.waitForTimeout(1200);
    await caretAtEnd(page.locator(".bn-editor p").last());
    for (let i = 1; i <= 40; i++) {
      await page.keyboard.press("Enter");
      await page.keyboard.type(`Line ${i}`);
    }
    await page.waitForTimeout(1500);
    const topBlock = () =>
      page.evaluate(() => {
        const main = document.querySelector(".main");
        const line = main.getBoundingClientRect().top + 8;
        const hit = [...document.querySelectorAll(".bn-editor .bn-block-outer[data-id]")].filter((el) => {
          const r = el.getBoundingClientRect();
          return r.top <= line && r.bottom > line;
        });
        return hit.at(-1)?.textContent ?? null;
      });
    await page.locator(".main").evaluate((el) => el.scrollTo(0, 700));
    await page.waitForTimeout(800);
    const topBefore = await topBlock();
    check("a page's address names the block at the top of the view", /#blk_[0-9a-z]+$/.test(page.url()) && topBefore !== null, `${page.url()} ${topBefore}`);
    await page.reload();
    await page.waitForTimeout(1800);
    check("and opening it scrolls that block to the top", (await topBlock()) === topBefore, `${await topBlock()} vs ${topBefore}`);

    // Spec: BLK-5, BLK-6
    await page.setViewportSize({ width: 390, height: 800 });
    await page.goto(url);
    await page.waitForTimeout(1500);
    if (await page.getByRole("button", { name: "Close the assistant" }).isVisible()) await page.getByRole("button", { name: "Close the assistant" }).click();
    const lineBlock = (n) => page.locator(".bn-editor .bn-block-outer", { hasText: new RegExp(`^Line ${n}$`) });
    const l3 = await lineBlock(3).boundingBox();
    await page.mouse.move(l3.x + 60, l3.y + l3.height / 2);
    await page.waitForTimeout(300);
    const plus = await page.locator(".bn-side-menu button").first().boundingBox();
    const handle = await page.locator('.bn-side-menu [draggable="true"]').boundingBox();
    const text = await page.locator(".bn-editor .bn-inline-content").first().boundingBox();
    check("on a phone the add button sits over the handle", plus && handle && handle.y >= plus.y + plus.height - 2 && Math.abs(handle.x - plus.x) < 6, JSON.stringify({ plus, handle }));
    check("and the text starts close to the screen's edge", text && text.x <= 44, JSON.stringify(text));
    const l1 = await lineBlock(1).boundingBox();
    await page.evaluate(
      async ({ from, to }) => {
        const el = document.querySelector('.bn-side-menu [draggable="true"]');
        const at = (x, y) => new Touch({ identifier: 1, target: el, clientX: x, clientY: y });
        const fire = (type, t) =>
          el.dispatchEvent(new TouchEvent(type, { touches: type === "touchend" ? [] : [t], targetTouches: type === "touchend" ? [] : [t], changedTouches: [t], bubbles: true, cancelable: true }));
        fire("touchstart", at(from.x, from.y));
        for (let i = 1; i <= 8; i++) {
          fire("touchmove", at(from.x, from.y + ((to.y - from.y) * i) / 8));
          await new Promise((r) => setTimeout(r, 40));
        }
        await new Promise((r) => setTimeout(r, 100));
        fire("touchend", at(from.x, to.y));
      },
      { from: { x: handle.x + handle.width / 2, y: handle.y + handle.height / 2 }, to: { x: 0, y: l1.y + 4 } },
    );
    await page.waitForTimeout(1500);
    const order = (await q(`SELECT content FROM blocks WHERE parent_id = '${parent}' AND deleted_at IS NULL AND content LIKE '%Line %' ORDER BY position`)).map((r) => /Line \d+/.exec(r.content)?.[0]);
    check("a finger drags a block by its handle", order.indexOf("Line 3") >= 0 && order.indexOf("Line 3") < order.indexOf("Line 1"), order.slice(0, 5).join(", "));
    await page.setViewportSize({ width: 1200, height: 800 });

    // Spec: CHAT-8
    await chat([{ text: `It's on [page 4](/library/${tocItem.id}#page=4).` }]);
    await page.goto(APP + "/library/" + tocItem.id);
    await page.waitForTimeout(800);
    await page.getByRole("button", { name: "Discuss" }).click();
    await page.waitForURL(/\/page\/blk_/);
    await page.waitForTimeout(800);
    await page.locator(".chat-block textarea").first().fill("Where is the halting problem?");
    await page.locator(".chat-block textarea").first().press("Enter");
    await page.locator(".chat-block a", { hasText: "page 4" }).click({ timeout: 5000 });
    await page.waitForURL(/\/library\/lib_.*#page=4$/);
    await page.waitForTimeout(2500);
    check("an address in an answer opens in the app, at the page", (await page.locator(".pdf-toolbar").innerText()).includes("4 / 6"));

    // Spec: LEAN-1, LEAN-2, LEAN-3, LEAN-4, LEAN-5, LEAN-9
    await page.setViewportSize({ width: 1200, height: 800 });
    await page.goto(url);
    await page.waitForTimeout(1200);
    await page.locator(".tree-new").click();
    await page.waitForTimeout(600);
    await page.locator(".page-title").fill("Proofs");
    await page.waitForTimeout(600);
    await page.locator(".bn-editor").click();
    await page.keyboard.type("/lean");
    await page.waitForTimeout(500);
    await page.keyboard.press("Enter");
    await page.waitForTimeout(500);
    check("/lean makes a Lean block, ready to type in", (await page.locator(".lean-block").count()) === 1 && (await page.evaluate(() => document.activeElement?.classList.contains("lean-input"))));
    await page.keyboard.type("theorem t (n : \\N) : n + 0 = n := by\n  sorry");
    const leanSource = () => page.locator(".lean-input").inputValue();
    check("a backslash abbreviation turns into its symbol", (await leanSource()).startsWith("theorem t (n : ℕ) :"), await leanSource());
    await page.getByLabel("Module name").fill("Peano");
    await page.waitForTimeout(2500);
    check("a computer verifies it, and says it holds by sorry", (await page.locator(".lean-status").innerText()).includes("Verified with sorry"), await page.locator(".lean-status").innerText());
    check("the sorry is underlined, and Lean's message shown", (await page.locator(".lean-mark.warning").count()) >= 1 && (await page.locator(".lean-message").innerText()).includes("sorry"));
    const leanRow = async (id) => (await q(`SELECT c.status, c.source_hash, c.deps FROM lean_checks c JOIN blocks b ON b.id = c.block_id WHERE json_extract(b.props, '$.name') = '${id}'`))[0];
    const peanoRow = await leanRow("Peano");
    const expectHash = require("node:crypto").createHash("sha256").update(`Peano\n${await leanSource()}`).digest("hex");
    check("the verdict is kept with the source it holds for", peanoRow?.status === "sorry" && peanoRow?.source_hash === expectHash, JSON.stringify(peanoRow));
    await page.locator(".lean-input").fill("theorem t (n : ℕ) : n + 0 = n := by\n  simp");
    await page.waitForTimeout(2500);
    check("changed and checked again, it's verified", (await page.locator(".lean-status").innerText()).includes("Verified") && !(await page.locator(".lean-status").innerText()).includes("sorry"));
    await page.locator(".lean-input").click();
    await page.keyboard.press("End");
    await page.waitForTimeout(800);
    check("the proof state at the cursor shows with the block", (await page.locator(".lean-goals").innerText()).includes("⊢ n + 0 = n"));
    // A block importing it: what it imports is part of its verdict.
    await page.locator(".bn-editor .bn-block-outer").last().click({ position: { x: 5, y: 5 } }).catch(() => undefined);
    await page.evaluate(() => (document.activeElement instanceof HTMLElement ? document.activeElement.blur() : undefined));
    await page.locator(".bn-editor").click({ position: { x: 60, y: 2 } });
    await page.keyboard.press("ControlOrMeta+End");
    await page.keyboard.press("Enter");
    await page.keyboard.type("/lean");
    await page.waitForTimeout(500);
    await page.keyboard.press("Enter");
    await page.waitForTimeout(500);
    await page.keyboard.type("import Book.Peano\n#eval 1 + 1");
    await page.locator(".lean-block").last().getByLabel("Module name").fill("UsesPeano");
    await page.waitForTimeout(2500);
    const uses = await leanRow("UsesPeano");
    const peanoHash = (await leanRow("Peano"))?.source_hash;
    check("a block's verdict holds for the blocks it imports as they were", JSON.parse(uses?.deps ?? "[]")[0]?.hash === peanoHash && uses?.status === "verified", JSON.stringify(uses));
    check("and what #eval printed shows under it", (await page.locator(".lean-block").last().locator(".lean-message.information").innerText()).includes("2"));
    const md = (await q(`SELECT type FROM blocks WHERE type = 'lean' AND deleted_at IS NULL`)).length;
    check("Lean blocks are stored as blocks of their own", md === 2, String(md));
    await page.goto(APP + "/settings");
    await page.waitForTimeout(800);
    check("Settings says whether this computer verifies Lean", (await page.locator(".settings-row", { hasText: "Lean" }).innerText()).includes("Ready · Lean v4.99.0"));
    await page.locator(".settings-row", { hasText: "Lean" }).click();
    await page.getByRole("heading", { name: "Lean" }).waitFor({ timeout: 5000 });
    await page.locator(".ai-screen", { hasText: "Ready: Lean" }).waitFor({ timeout: 5000 }).catch(() => undefined);
    check("and Settings → Lean says how it stands", (await page.locator(".ai-screen").innerText()).includes("Ready: Lean v4.99.0, with Mathlib."));

    // Spec: VOICE-1, VOICE-2, VOICE-3, VOICE-4, VOICE-6, VOICE-7, VOICE-8
    await page.goto(APP);
    await page.getByRole("button", { name: "New page" }).first().click();
    await page.waitForURL(/\/page\//);
    const voiceUrl = page.url();
    await page.locator(".page-title").fill("Spoken");
    await page.waitForTimeout(600);
    await page.locator(".bn-editor").click();
    await page.keyboard.type("/voice");
    await page.waitForTimeout(500);
    await page.keyboard.press("Enter");
    await page.waitForTimeout(500);
    check("/voice makes a voice note, ready to record", (await page.locator(".voice-block").count()) === 1 && (await page.locator(".voice-record").innerText()).includes("Record"));
    await page.locator(".voice-record").click();
    await page.getByLabel("Stop recording").waitFor({ timeout: 5000 });
    await page.waitForTimeout(1700);
    check("while it records, it says for how long", /0:0[1-3]/.test(await page.locator(".voice-head .voice-time").innerText()), await page.locator(".voice-head").innerText());
    await page.getByLabel("Stop recording").click();
    await page.getByLabel("Play").waitFor({ timeout: 5000 });
    const heard = await (await fetch(FAKE + "/fake-voice")).json();
    check("what the microphone heard went to Rust, in order, as it came", heard.length === 1 && heard[0].pushes >= 2 && heard[0].samples >= heard[0].rate, JSON.stringify(heard));
    await page.waitForTimeout(900);
    const voiceRow = async () => (await q("SELECT b.id, b.props, b.content, a.seconds FROM blocks b LEFT JOIN voice_audio a ON a.block_id = b.id WHERE b.type = 'voice' AND b.deleted_at IS NULL"))[0];
    let vr = await voiceRow();
    check("the recording is kept with its block, which holds its length", vr?.seconds >= 1 && Math.abs(JSON.parse(vr?.props ?? "{}").seconds - vr?.seconds) < 0.01, JSON.stringify(vr));
    check("without the speech model it says so, and still plays", (await page.locator(".voice-head").innerText()).includes("no speech model here") && (await page.locator(".voice-input").getAttribute("placeholder")) === "No transcript yet");
    await page.locator(".voice-head .voice-quiet").click();
    await page.getByRole("heading", { name: "Voice notes" }).waitFor({ timeout: 5000 });
    await page.locator(".ai-screen", { hasText: "isn't on this device yet" }).waitFor({ timeout: 5000 }).catch(() => undefined);
    check("it leads to Settings → Voice notes, which says the model isn't here", page.url().endsWith("/settings/voice") && (await page.locator(".ai-screen").innerText()).includes("The speech model isn't on this device yet."));
    await page.getByRole("button", { name: /Download the speech model/ }).click();
    await page.locator(".ai-screen", { hasText: "is on this device" }).waitFor({ timeout: 5000 }).catch(() => undefined);
    check("downloaded, it says the model is on this device", (await page.locator(".ai-screen").innerText()).includes("The speech model is on this device"));
    await page.goto(APP + "/settings");
    await page.waitForTimeout(800);
    check("and Settings says voice notes are transcribed here", (await page.locator(".settings-row", { hasText: "Voice notes" }).innerText()).includes("Transcribed on this device"));
    await page.goto(voiceUrl);
    await page.locator(".voice-block").waitFor({ timeout: 5000 });
    await page.getByRole("button", { name: "Transcribe", exact: true }).click();
    await page.locator(".voice-head", { hasText: "Danish" }).waitFor({ timeout: 5000 }).catch(() => undefined);
    check("asked, the device transcribes it: the transcript is the note's text, in its language", (await page.locator(".voice-input").inputValue()).startsWith("Det her er en tanke, sagt højt.") && (await page.locator(".voice-head").innerText()).includes("Danish"), await page.locator(".voice-block").innerText());
    await page.waitForTimeout(900);
    vr = await voiceRow();
    check("the transcript is the block's content, with the model that wrote it", JSON.parse(vr?.content ?? '""').includes("And then a second one") && JSON.parse(vr?.props ?? "{}").model === "whisper-fake" && JSON.parse(vr?.props ?? "{}").language === "da", JSON.stringify(vr));
    await page.locator(".voice-input").click();
    await page.keyboard.press("ControlOrMeta+End");
    await page.keyboard.type(" Rettet.");
    await page.waitForTimeout(900);
    vr = await voiceRow();
    const voiceRevisions = (await q(`SELECT id FROM revisions WHERE block_id = '${vr?.id}'`)).length;
    check("the author corrects it, and its changes are kept as any block's", JSON.parse(vr?.content ?? '""').endsWith("in English. Rettet.") && voiceRevisions >= 3, `${vr?.content} · ${voiceRevisions} revisions`);
    await page.getByLabel("Play").click();
    await page.getByLabel("Pause").waitFor({ timeout: 5000 }).catch(() => undefined);
    check("the recording plays", (await page.getByLabel("Pause").count()) === 1, errors.join(" | "));
    await page.getByLabel("Pause").click().catch(() => undefined);
    // Spec: BLK-8
    await page.getByRole("button", { name: "Collapse transcript" }).click();
    await page.waitForTimeout(900);
    vr = await voiceRow();
    check("folded, a voice note keeps its player and puts its transcript away", (await page.locator(".voice-input").count()) === 0 && (await page.getByLabel("Play").count()) === 1 && JSON.parse(vr?.props ?? "{}").collapsed === true, vr?.props);
    if (process.env.CHECK_SHOTS) await page.screenshot({ path: join(process.env.CHECK_SHOTS, "voice-folded.png") });
    await page.reload();
    await page.getByRole("button", { name: "Expand transcript" }).click({ timeout: 5000 });
    await page.waitForTimeout(900);
    vr = await voiceRow();
    check("it stays folded after a reload, and unfolds with its transcript", (await page.locator(".voice-input").inputValue()).endsWith("Rettet.") && !("collapsed" in JSON.parse(vr?.props ?? "{}")), vr?.props);
    // A second note, recorded with the model here: transcribed by itself when the recording ends.
    await page.evaluate(() => (document.activeElement instanceof HTMLElement ? document.activeElement.blur() : undefined));
    await page.locator(".bn-editor").click({ position: { x: 60, y: 2 } });
    await page.keyboard.press("ControlOrMeta+End");
    await page.keyboard.press("Enter");
    await page.keyboard.type("/voice");
    await page.waitForTimeout(500);
    await page.keyboard.press("Enter");
    await page.waitForTimeout(500);
    await page.locator(".voice-record").click();
    await page.getByLabel("Stop recording").waitFor({ timeout: 5000 });
    await page.waitForTimeout(1200);
    await page.getByLabel("Stop recording").click();
    await page.locator(".voice-block").last().locator(".voice-head", { hasText: "Danish" }).waitFor({ timeout: 6000 }).catch(() => undefined);
    check("with the model here, a recording is transcribed by itself when it ends", (await page.locator(".voice-input").last().inputValue()).startsWith("Det her er en tanke"), await page.locator(".voice-block").last().innerText());
    await page.waitForTimeout(900);
    check("both voice notes are blocks of their own, each with its recording", (await q("SELECT b.id FROM blocks b JOIN voice_audio a ON a.block_id = b.id WHERE b.type = 'voice' AND b.deleted_at IS NULL")).length === 2);

    // Spec: DRAW-1, DRAW-2, DRAW-3, DRAW-4, DRAW-5, DRAW-6, DRAW-7
    await page.goto(APP);
    await page.getByRole("button", { name: "New page" }).first().click();
    await page.waitForURL(/\/page\//);
    const drawingUrl = page.url();
    await page.locator(".page-title").fill("Sketches");
    await page.waitForTimeout(600);
    await page.locator(".bn-editor").click();
    await page.keyboard.type("/drawing");
    await page.waitForTimeout(500);
    await page.keyboard.press("Enter");
    await page.waitForTimeout(500);
    const sheetBox = await page.locator(".drawing-page .drawing-sheet").boundingBox();
    check(
      "/drawing makes a drawing: an upright sheet the width of the text",
      (await page.locator(".drawing-page").count()) === 1 && sheetBox !== null && Math.abs(sheetBox.height / sheetBox.width - 1.4142) < 0.02,
      JSON.stringify(sheetBox),
    );
    /** Draws a line across the sheet of `scope`, from and to fractions of its size. */
    const drawLine = async (scope, from, to) => {
      const box = await page.locator(`${scope} .drawing-sheet`).boundingBox();
      if (!box) return;
      await page.mouse.move(box.x + box.width * from[0], box.y + box.height * from[1]);
      await page.mouse.down();
      for (let i = 1; i <= 8; i++) {
        const t = i / 8;
        await page.mouse.move(box.x + box.width * (from[0] + (to[0] - from[0]) * t), box.y + box.height * (from[1] + (to[1] - from[1]) * t));
      }
      await page.mouse.up();
    };
    const strokesIn = (scope) => page.locator(`${scope} .drawing-sheet path[data-stroke]`).count();
    const strokeRows = async () => q("SELECT s.id, s.block_id, s.points, s.width, s.erased_at, b.type FROM drawing_strokes s LEFT JOIN blocks b ON b.id = s.block_id ORDER BY s.created_at, s.id");
    await drawLine(".drawing-page", [0.2, 0.1], [0.8, 0.1]);
    await drawLine(".drawing-page", [0.2, 0.3], [0.8, 0.3]);
    await page.waitForTimeout(900);
    let sr = await strokeRows();
    check(
      "a mouse draws on it, and each stroke is a row of its own under the block",
      (await strokesIn(".drawing-page")) === 2 && sr.length === 2 && sr.every((r) => r.type === "drawing" && r.erased_at === null && r.width === 6 && JSON.parse(r.points).length >= 9),
      JSON.stringify(sr.map((r) => [r.type, r.width, r.erased_at])),
    );
    const expandBox = await page.getByRole("button", { name: "Full screen" }).boundingBox();
    check("its tools run the sheet's width", expandBox !== null && sheetBox !== null && Math.abs(expandBox.x + expandBox.width - (sheetBox.x + sheetBox.width)) < 2, JSON.stringify([expandBox, sheetBox]));
    // Spec: DRAW-11
    check("on a computer no stylus has been used on, a page ends as before", (await page.locator(".page-tail").count()) === 0);
    check("drawing selects no text and moves no block", (await page.evaluate(() => String(window.getSelection() ?? "").length)) === 0 && (await page.locator(".drawing-page").count()) === 1);
    await page.getByRole("button", { name: "Undo" }).click();
    await page.waitForTimeout(400);
    sr = await strokeRows();
    check("undo takes the last stroke away", (await strokesIn(".drawing-page")) === 1 && sr[1]?.erased_at !== null && sr[0]?.erased_at === null);
    await page.getByRole("button", { name: "Redo" }).click();
    await page.waitForTimeout(400);
    sr = await strokeRows();
    check("redo brings it back", (await strokesIn(".drawing-page")) === 2 && sr.every((r) => r.erased_at === null));
    await page.getByRole("button", { name: "Eraser" }).click();
    await drawLine(".drawing-page", [0.5, 0.02], [0.5, 0.18]);
    await page.waitForTimeout(400);
    sr = await strokeRows();
    check("the eraser takes away the stroke it crosses, whole", (await strokesIn(".drawing-page")) === 1 && sr[0]?.erased_at !== null && sr[1]?.erased_at === null);
    await page.getByRole("button", { name: "Pen, broad" }).click();
    await page.getByRole("button", { name: "Full screen" }).click();
    await page.waitForURL(/\/drawing\/blk_/);
    await page.locator(".drawing-screen .drawing-sheet path[data-stroke]").first().waitFor({ timeout: 5000 });
    const fullBox = await page.locator(".drawing-screen .drawing-sheet").boundingBox();
    const viewport = page.viewportSize();
    check(
      "full screen is a screen of its own, filling the window, with the strokes",
      (await strokesIn(".drawing-screen")) === 1 && fullBox !== null && viewport !== null && fullBox.height > viewport.height * 0.8,
      JSON.stringify(fullBox),
    );
    await drawLine(".drawing-screen", [0.2, 0.6], [0.8, 0.7]);
    await page.waitForTimeout(700);
    sr = await strokeRows();
    check("what's drawn there is the same drawing's, in the pen picked", (await strokesIn(".drawing-screen")) === 2 && sr.length === 3 && sr[2]?.width === 12 && sr[2]?.block_id === sr[0]?.block_id);
    await page.getByRole("button", { name: "Done" }).click();
    await page.waitForURL((u) => u.href.startsWith(drawingUrl));
    await page.locator(".drawing-page .drawing-sheet path[data-stroke]").nth(1).waitFor({ timeout: 5000 }).catch(() => undefined);
    check("Done goes back to the page, which shows it as drawn", page.url().startsWith(drawingUrl) && (await strokesIn(".drawing-page")) === 2, page.url());
    await page.reload();
    await page.locator(".drawing-page .drawing-sheet path[data-stroke]").nth(1).waitFor({ timeout: 5000 }).catch(() => undefined);
    check("and it's kept", (await strokesIn(".drawing-page")) === 2);

    // Spec: BLK-8
    await drawLine(".drawing-page", [0.2, 0.2], [0.8, 0.2]);
    if (process.env.CHECK_SHOTS) await page.screenshot({ path: join(process.env.CHECK_SHOTS, "drawing-open.png") });
    await page.getByRole("button", { name: "Collapse drawing" }).click();
    await page.waitForTimeout(900);
    const drawingProps = async () => JSON.parse((await q("SELECT props FROM blocks WHERE type = 'drawing' AND deleted_at IS NULL"))[0]?.props ?? "{}");
    check(
      "a drawing folds to one line that says how much is on it",
      !(await page.locator(".drawing-page .drawing-sheet").isVisible()) && (await page.locator(".drawing-page").innerText()).includes("3 strokes") && (await drawingProps()).collapsed === true,
      await page.locator(".drawing-page").innerText(),
    );
    if (process.env.CHECK_SHOTS) await page.screenshot({ path: join(process.env.CHECK_SHOTS, "drawing-folded.png") });
    await page.getByRole("button", { name: "Expand drawing" }).click();
    await page.getByRole("button", { name: "Undo" }).click();
    await page.waitForTimeout(900);
    check("unfolded, it's as it was, and undo still reaches back", (await page.locator(".drawing-page .drawing-sheet").isVisible()) && (await strokesIn(".drawing-page")) === 2 && !("collapsed" in (await drawingProps())));

    // Spec: DRAW-3, DRAW-6, DRAW-7
    // A tablet with a pen, as an Onyx Boox is: a pen draws with its pressure, a finger scrolls the page past the sheet.
    {
      const tablet = await browser.newContext({ viewport: { width: 412, height: 600 }, hasTouch: true });
      const boox = await tablet.newPage();
      await boox.addInitScript({ path: join(__dirname, "fake-tauri-init.js") });
      await boox.goto(drawingUrl);
      await boox.locator(".drawing-page .drawing-sheet path[data-stroke]").nth(1).waitFor({ timeout: 8000 }).catch(() => undefined);
      const cdp = await tablet.newCDPSession(boox);
      const rowsNow = async () => (await strokeRows()).length;
      /** A pen's stroke across the sheet in `scope`, pressing with `force`. */
      const penLine = async (scope, from, to, force) => {
        const box = await boox.locator(`${scope} .drawing-sheet`).boundingBox();
        if (!box) return;
        const xy = (f) => ({ x: box.x + box.width * f[0], y: box.y + box.height * f[1] });
        const pen = { pointerType: "pen", force, button: "left" };
        await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", ...xy(from), ...pen, buttons: 1, clickCount: 1 });
        for (let i = 1; i <= 8; i++) {
          const t = i / 8;
          await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...xy([from[0] + (to[0] - from[0]) * t, from[1] + (to[1] - from[1]) * t]), ...pen, buttons: 1 });
        }
        await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...xy(to), ...pen, buttons: 0, clickCount: 1 });
      };
      /** A finger's drag across the sheet in `scope`. */
      const fingerLine = async (scope, from, to) => {
        const box = await boox.locator(`${scope} .drawing-sheet`).boundingBox();
        if (!box) return;
        const xy = (f) => ({ x: box.x + box.width * f[0], y: box.y + box.height * f[1] });
        await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [xy(from)] });
        for (let i = 1; i <= 8; i++) {
          const t = i / 8;
          await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [xy([from[0] + (to[0] - from[0]) * t, from[1] + (to[1] - from[1]) * t])] });
        }
        await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      };
      const before = await rowsNow();
      await penLine(".drawing-page", [0.2, 0.4], [0.8, 0.45], 0.9);
      await boox.waitForTimeout(900);
      const pressed = (await strokeRows()).at(-1);
      const pressures = JSON.parse(pressed?.points ?? "[]").filter((_, i) => i % 3 === 2);
      check(
        "on a tablet a pen draws in the page, with its pressure, and the stroke stays",
        (await rowsNow()) === before + 1 && pressures.length >= 9 && pressures.every((p) => p === 0.9) && (await boox.locator(".drawing-page .drawing-sheet path[data-stroke]").count()) === 3,
        JSON.stringify(pressures),
      );
      const top = (await boox.locator(".drawing-page .drawing-sheet").boundingBox())?.y ?? 0;
      await fingerLine(".drawing-page", [0.5, 0.6], [0.5, 0.2]);
      await boox.waitForTimeout(600);
      const scrolledTo = (await boox.locator(".drawing-page .drawing-sheet").boundingBox())?.y ?? 0;
      check("a finger on the sheet scrolls the page and draws nothing", scrolledTo < top - 50 && (await rowsNow()) === before + 1, `${top} → ${scrolledTo}`);
      // As a person would: the button scrolled into sight, then tapped. Tapped
      // in the same moment Playwright scrolls it in, Chromium sends the touch
      // to it but fires no click.
      const fullScreen = boox.getByRole("button", { name: "Full screen" });
      await fullScreen.scrollIntoViewIfNeeded();
      await boox.waitForTimeout(300);
      await fullScreen.tap();
      await boox.waitForURL(/\/drawing\/blk_/, { timeout: 5000 }).catch(() => undefined);
      await boox.locator(".drawing-screen .drawing-sheet path[data-stroke]").nth(2).waitFor({ timeout: 5000 }).catch(() => undefined);
      const fullBox = await boox.locator(".drawing-screen").boundingBox();
      check(
        "a tap on Full screen opens it over the whole screen, with the strokes",
        /\/drawing\/blk_/.test(boox.url()) && fullBox !== null && fullBox.x === 0 && fullBox.y === 0 && fullBox.width === 412 && fullBox.height === 600 && (await boox.locator(".drawing-screen .drawing-sheet path[data-stroke]").count()) === 3,
        `${boox.url()} ${JSON.stringify(fullBox)}`,
      );
      await fingerLine(".drawing-screen", [0.3, 0.8], [0.7, 0.85]);
      await boox.waitForTimeout(700);
      check("full screen, a finger draws", (await rowsNow()) === before + 2);
      await penLine(".drawing-screen", [0.3, 0.9], [0.7, 0.92], 0.4);
      await boox.waitForTimeout(700);
      await fingerLine(".drawing-screen", [0.3, 0.7], [0.7, 0.75]);
      await boox.waitForTimeout(700);
      check("once a pen has drawn there, only the pen draws", (await rowsNow()) === before + 3 && (await boox.locator(".drawing-screen .drawing-sheet path[data-stroke]").count()) === 5);
      await boox.getByRole("button", { name: "Done" }).tap();
      await boox.waitForURL((u) => u.href.startsWith(drawingUrl), { timeout: 5000 }).catch(() => undefined);
      check("Done goes back to the page", boox.url().startsWith(drawingUrl) && (await boox.locator(".drawing-screen").count()) === 0, boox.url());
      await tablet.close();
    }

    // Spec: DRAW-9
    // A Boox: full screen, the panel draws the pen's line (the fake stands in for its pen layer) and each stroke comes to the sheet as the pen lifts.
    {
      await fetch(`${FAKE}/fake-onyx`, { method: "POST", body: JSON.stringify({ device: true }) });
      const blockId = (await strokeRows())[0]?.block_id ?? "";
      const tablet = await browser.newContext({ viewport: { width: 412, height: 600 }, deviceScaleFactor: 2, hasTouch: true });
      const boox = await tablet.newPage();
      await boox.addInitScript({ path: join(__dirname, "fake-tauri-init.js") });
      await boox.goto(`${new URL(drawingUrl).origin}/drawing/${blockId}`);
      await boox.locator(".drawing-screen .drawing-sheet path[data-stroke]").first().waitFor({ timeout: 8000 }).catch(() => undefined);
      const asked = async () => (await fetch(`${FAKE}/fake-onyx`)).json();
      const waitAsked = async (cmd, n = 1) => {
        for (let i = 0; i < 50; i++) {
          if ((await asked()).filter((a) => a.cmd === cmd).length >= n) return true;
          await boox.waitForTimeout(100);
        }
        return false;
      };
      await waitAsked("begin");
      await boox.waitForTimeout(500);
      // Where it draws as the sheet settled: as it began, or as it was last moved.
      const begun = (await asked()).filter((a) => a.cmd === "begin" || a.cmd === "update").at(-1)?.args;
      const paperBox = await boox.locator(".drawing-screen .drawing-paper").boundingBox();
      const limit = begun?.limit;
      check(
        "full screen on a Boox, the panel draws the pen's line over the paper, in the web view's pixels",
        limit !== undefined &&
          paperBox !== null &&
          // The paper within its outline (a pixel each side), at a device pixel ratio of 2.
          Math.abs(limit.left - (paperBox.x + 1) * 2) <= 2 &&
          Math.abs(limit.top - (paperBox.y + 1) * 2) <= 2 &&
          Math.abs(limit.right - (paperBox.x + paperBox.width - 1) * 2) <= 2 &&
          Math.abs(limit.bottom - Math.min(600, paperBox.y + paperBox.height - 1) * 2) <= 2 &&
          begun.enabled === true &&
          begun.strokeWidth > 1 &&
          typeof begun.color === "number",
        JSON.stringify({ begun, paperBox }),
      );
      const rowsNow = async () => (await strokeRows()).length;
      const emit = (event, payload) => boox.evaluate(([e, p]) => window.__FAKE_PLUGIN_EMIT__("onyx-pen", e, p), [event, payload]);
      /** A stroke as the panel hands it over: from `from` to `to` (fractions of its rectangle), in the web view's pixels. */
      const panelLine = (from, to, pressure) => {
        const w = limit.right - limit.left;
        const h = limit.bottom - limit.top;
        const points = [];
        for (let i = 0; i <= 9; i++) {
          const t = i / 9;
          points.push(limit.left + w * (from[0] + (to[0] - from[0]) * t), limit.top + h * (from[1] + (to[1] - from[1]) * t), pressure);
        }
        return { points };
      };
      await emit("state", { on: true });
      const before = await rowsNow();
      await emit("begin", {});
      await emit("stroke", panelLine([0.2, 0.5], [0.8, 0.5], 0.7));
      await boox.waitForTimeout(700);
      const drawn = (await strokeRows()).at(-1);
      const flat = JSON.parse(drawn?.points ?? "[]");
      const xs = flat.filter((_, i) => i % 3 === 0);
      const ys = flat.filter((_, i) => i % 3 === 1);
      check(
        "a stroke from the panel is kept where it was drawn, with its pressure",
        (await rowsNow()) === before + 1 &&
          drawn?.block_id === blockId &&
          Math.abs(Math.min(...xs) - 200) < 15 &&
          Math.abs(Math.max(...xs) - 800) < 15 &&
          ys.every((y) => Math.abs(y - (limit.bottom - limit.top) / 2 / ((limit.right - limit.left) / 1000)) < 15) &&
          flat.filter((_, i) => i % 3 === 2).every((p) => p === 0.7),
        JSON.stringify({ xs, ys: ys.slice(0, 3) }),
      );
      check("then the panel is asked to show the sheet again", await waitAsked("refresh"));
      // The pen's own events, should the web view get them too: the panel's stroke stands, not a second one.
      const box = await boox.locator(".drawing-screen .drawing-sheet").boundingBox();
      const cdp = await tablet.newCDPSession(boox);
      const penLine = async (from, to) => {
        if (!box) return;
        const xy = (f) => ({ x: box.x + box.width * f[0], y: box.y + box.height * f[1] });
        const pen = { pointerType: "pen", force: 0.5, button: "left" };
        await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", ...xy(from), ...pen, buttons: 1, clickCount: 1 });
        for (let i = 1; i <= 8; i++) {
          const t = i / 8;
          await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...xy([from[0] + (to[0] - from[0]) * t, from[1] + (to[1] - from[1]) * t]), ...pen, buttons: 1 });
        }
        await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...xy(to), ...pen, buttons: 0, clickCount: 1 });
      };
      await penLine([0.2, 0.2], [0.8, 0.2]);
      await emit("stroke", panelLine([0.2, 0.2], [0.8, 0.2], 0.5));
      await boox.waitForTimeout(1200);
      check("the pen's stroke is kept once, as the panel drew it", (await rowsNow()) === before + 2);
      await penLine([0.2, 0.3], [0.8, 0.3]);
      await boox.waitForTimeout(1200);
      check("a stroke the panel misses is kept as the page saw it", (await rowsNow()) === before + 3);
      await boox.getByRole("button", { name: "Eraser" }).click();
      await boox.waitForTimeout(300);
      const updates = (await asked()).filter((a) => a.cmd === "update");
      check("with the eraser picked, the panel stops drawing the pen's line", updates.at(-1)?.args?.enabled === false, JSON.stringify(updates.at(-1)));
      await emit("erase", panelLine([0.5, 0.4], [0.5, 0.6], 0.5));
      await boox.waitForTimeout(700);
      const rows = await strokeRows();
      check("the eraser end on the panel erases the stroke it crosses", rows.find((r) => r.id === drawn?.id)?.erased_at !== null && rows.filter((r) => r.erased_at === null).length >= 4);
      await boox.getByRole("button", { name: "Done" }).click();
      check("leaving full screen ends the pen layer", await waitAsked("end"));

      // Spec: DRAW-10, DRAW-11
      // Back on the page, a stylus having been used here: below the last block the pen makes a drawing, and a button does.
      await boox.locator(".page-tail").waitFor({ timeout: 8000 }).catch(() => undefined);
      check("on a device a stylus has been used on, a page offers a drawing below its last block", (await boox.locator(".page-tail .page-tail-add").count()) === 1);
      const drawingsNow = () => boox.locator(".drawing-page").count();
      const drawingsBefore = await drawingsNow();
      const tailPen = async (from, to) => {
        await boox.locator(".page-tail").scrollIntoViewIfNeeded();
        const area = await boox.locator(".page-tail-area").boundingBox();
        if (!area) return null;
        const xy = (f) => ({ x: area.x + area.width * f[0], y: area.y + area.height * f[1] });
        const pen = { pointerType: "pen", force: 0.6, button: "left" };
        await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", ...xy(from), ...pen, buttons: 1, clickCount: 1 });
        for (let i = 1; i <= 8; i++) {
          const t = i / 8;
          await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...xy([from[0] + (to[0] - from[0]) * t, from[1] + (to[1] - from[1]) * t]), ...pen, buttons: 1 });
        }
        await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...xy(to), ...pen, buttons: 0, clickCount: 1 });
        return area;
      };
      // Spec: DRAW-12
      // Typing in the page's last line, the keyboard is up: Boox's writes by hand and would take the pen's line for text.
      await boox.evaluate(() => document.querySelector(".bn-editor")?.focus());
      const typing = await boox.evaluate(() => document.activeElement?.closest(".bn-editor") !== null);
      const typingWhere = await boox.evaluate(() => `${document.activeElement?.tagName}.${document.activeElement?.className}`);
      const awayBefore = (await asked()).filter((a) => a.cmd === "keyboard_away").length;
      await tailPen([0.4, 0.5], [0.4, 0.5]);
      await boox.waitForTimeout(500);
      check("a pen's tap there makes nothing", (await drawingsNow()) === drawingsBefore);
      check(
        "touching the space below the page's end takes the focus from the text and puts Boox's keyboard away",
        typing && (await boox.evaluate(() => document.activeElement?.closest(".bn-editor") === null || document.activeElement === null)) && (await waitAsked("keyboard_away", awayBefore + 1)),
        JSON.stringify({ typing, typingWhere, after: await boox.evaluate(() => `${document.activeElement?.tagName}.${document.activeElement?.className}`), asked: (await asked()).map((a) => a.cmd) }),
      );
      const rowsBeforeTail = await rowsNow();
      const tailArea = await tailPen([0.2, 0.5], [0.8, 0.6]);
      await boox.locator(".drawing-page").nth(drawingsBefore).waitFor({ timeout: 5000 }).catch(() => undefined);
      await boox.waitForTimeout(700);
      const madeRow = (await strokeRows()).at(-1);
      const madeFlat = JSON.parse(madeRow?.points ?? "[]");
      const madeXs = madeFlat.filter((_, i) => i % 3 === 0);
      const madeYs = madeFlat.filter((_, i) => i % 3 === 1);
      const sheetWidth = (await boox.locator(".drawing-page .drawing-sheet").nth(drawingsBefore).boundingBox())?.width ?? 0;
      check(
        "a pen's line there makes a drawing at the page's end, holding the line where it was drawn",
        (await drawingsNow()) === drawingsBefore + 1 &&
          (await rowsNow()) === rowsBeforeTail + 1 &&
          madeRow?.block_id !== blockId &&
          (await boox.locator(".drawing-page").nth(drawingsBefore).locator("path[data-stroke]").count()) === 1 &&
          Math.abs(Math.min(...madeXs) - 200) < 15 &&
          Math.abs(Math.max(...madeXs) - 800) < 15 &&
          Math.abs(madeYs[0] - (tailArea ? (0.5 * tailArea.height * 1000) / tailArea.width : 0)) < 15,
        JSON.stringify({ madeXs: [Math.min(...madeXs), Math.max(...madeXs)], y0: madeYs[0], tailArea }),
      );
      check(
        "it's as wide as the space it was drawn in, and nothing takes text (the keyboard stays down)",
        tailArea !== null && Math.abs(sheetWidth - tailArea.width) <= 2 && (await boox.evaluate(() => document.activeElement?.closest(".bn-editor") === null || document.activeElement === null)),
        `${sheetWidth} vs ${tailArea?.width}`,
      );
      await boox.locator(".page-tail-add").tap();
      await boox.locator(".drawing-page").nth(drawingsBefore + 1).waitFor({ timeout: 5000 }).catch(() => undefined);
      check(
        "the button adds an empty drawing after it, without the keyboard",
        (await drawingsNow()) === drawingsBefore + 2 &&
          (await boox.locator(".drawing-page").nth(drawingsBefore + 1).locator("path[data-stroke]").count()) === 0 &&
          (await boox.evaluate(() => document.activeElement?.closest(".bn-editor") === null || document.activeElement === null)),
      );
      await boox.waitForTimeout(1500);
      const kept = await q(`SELECT count(*) AS n FROM blocks WHERE type = 'drawing' AND deleted_at IS NULL AND parent_id = (SELECT parent_id FROM blocks WHERE id = '${blockId}')`);
      check("both are kept as blocks of the page", kept[0]?.n === drawingsBefore + 2, JSON.stringify(kept));
      await tablet.close();
      await fetch(`${FAKE}/fake-onyx`, { method: "POST", body: JSON.stringify({ device: false }) });
    }

    // Spec: LIB-23, LIB-24, LIB-27
    await page.setViewportSize({ width: 1200, height: 800 });
    await fetch(`${FAKE}/fake-model`, {
      method: "POST",
      body: JSON.stringify({
        answer: {
          title: "Something else",
          authors: [
            { name: "A. Vaswani", institutions: ["Google Brain"] },
            { name: "N. Shazeer", institutions: ["Google Brain"] },
            { name: "N. Parmar", institutions: ["Google Research"] },
            { name: "J. Uszkoreit", institutions: ["Google Research"] },
            { name: "L. Jones", institutions: ["Google Research"] },
          ],
          year: 1999,
          kind: "book",
        },
      }),
    });
    await page.goto(APP + "/library");
    await page.waitForTimeout(800);
    await page.getByRole("button", { name: "Add to library" }).click();
    await page.getByLabel("arXiv number or web address").fill("arXiv:1706.03762v5");
    await page.getByRole("button", { name: "Add from arXiv" }).click();
    await page.waitForURL(/\/library\/lib_/, { timeout: 15000 });
    await page.waitForTimeout(2500);
    const arx = (await q("SELECT i.id, i.title, i.year, i.kind, i.arxiv_id, length(f.data) AS pdf, h.html FROM library_items i LEFT JOIN library_files f ON f.item_id = i.id LEFT JOIN library_html h ON h.item_id = i.id WHERE i.arxiv_id IS NOT NULL"))[0];
    check("a paper comes from arXiv by its number, with arXiv's title and year", arx?.title === "Attention Is All You Need" && arx?.year === 2017 && arx?.kind === "paper" && arx?.arxiv_id === "1706.03762", JSON.stringify({ ...arx, html: undefined }));
    check("with its PDF and its HTML version", arx?.pdf > 1000 && typeof arx?.html === "string" && arx.html.includes("ltx_section"));
    check("the HTML keeps its figures inside it, named from the page's address as a browser reads them", arx?.html.includes('src="data:image/png;base64,') && arx?.html.includes('src="data:image/svg+xml;base64,'));
    check("without LaTeX's leftovers: unknown commands, the logos before the title, author notes", !arx?.html.includes("affillogo") && !arx?.html.includes("ltx_ERROR") && !arx?.html.includes("Affiliation: [") && !arx?.html.includes("brain.svg"));
    check("and carries nothing that runs", !arx?.html.includes("<script") && !arx?.html.includes("onclick") && !arx?.html.includes("ltx_page_navbar"));
    const arxAuthors = await q(`SELECT p.name, i.name AS inst FROM authorships s JOIN people p ON p.id = s.person_id LEFT JOIN affiliations a ON a.authorship_id = s.id LEFT JOIN institutions i ON i.id = a.institution_id WHERE s.item_id = '${arx?.id}' ORDER BY s.position`);
    check("arXiv's authors stand, with the institutions the model read", arxAuthors.map((a) => `${a.name}/${a.inst}`).join(", ") === "Ashish Vaswani/Google Brain, Noam Shazeer/Google Brain, Niki Parmar/Google Research, Jakob Uszkoreit/Google Research, Llion Jones/Google Research", JSON.stringify(arxAuthors));

    // Spec: LIB-25, LIB-26
    check("on a computer it opens as its PDF, with a way to read it as text", (await page.locator(".pdf-page canvas").count()) >= 1 && (await page.getByRole("tab", { name: "Text" }).count()) === 1);
    await page.getByRole("tab", { name: "Text" }).click();
    await page.waitForTimeout(1200);
    check("read as text, the address says so", /[?&]view=text/.test(page.url()), page.url());
    const reader = page.locator(".html-reader");
    check("the text shows, its maths as maths and its figure", (await reader.innerText()).includes("1 Introduction") && (await reader.locator("math").count()) >= 2 && (await reader.locator('img[src^="data:"]').count()) === 2);
    check("and LaTeX's source doesn't show as text", !(await reader.innerText()).includes("h_{t}"));
    if (!(await page.locator(".toc-panel").isVisible())) await page.locator(".toc-toggle").click();
    const tocText = await page.locator(".toc").innerText();
    check("its sections are its contents", ["1 Introduction", "2 Model", "2.1 Attention", "References"].every((s) => tocText.includes(s)), tocText);
    await page.locator(".toc-entry", { hasText: "2.1 Attention" }).click();
    await page.waitForTimeout(900);
    check("choosing a section goes there, and the address holds it", page.url().endsWith("#S2.SS1") && (await page.locator(".toc-entry.active").innerText()).includes("2.1"), page.url());
    await page.reload();
    await page.waitForTimeout(1800);
    const at = await page.evaluate(() => {
      const s = document.querySelector(".html-pages");
      const el = document.getElementById("S2.SS1");
      return s && el ? Math.round(el.getBoundingClientRect().top - s.getBoundingClientRect().top) : null;
    });
    check("and opening the address opens the text at that section", at !== null && Math.abs(at) < 30, String(at));

    // Spec: LIB-46
    await page.goto(`${APP}/library/${arx?.id}?view=text`);
    await page.waitForTimeout(1500);
    const scrollTopNow = () => page.locator(".html-pages").evaluate((s) => Math.round(s.scrollTop));
    await page.locator(".html-pages").evaluate((s) => s.scrollTo({ top: 120 }));
    await page.waitForTimeout(300);
    const followedFrom = await scrollTopNow();
    await page.evaluate(() => document.querySelector('.html-reader a[href="#bib"]')?.click());
    await page.waitForTimeout(500);
    const followedTo = await scrollTopNow();
    check("following a link in the text goes where it points, with a way back", followedTo > followedFrom + 300 && (await page.locator(".reader-back").isVisible()), `${followedFrom} → ${followedTo}`);
    await page.locator(".html-pages").evaluate((s) => s.scrollBy(0, 150));
    await page.waitForTimeout(300);
    await page.locator(".reader-back").click();
    await page.waitForTimeout(400);
    const returnedTo = await scrollTopNow();
    check("and Back returns to the same spot it was followed from, then goes away", Math.abs(returnedTo - followedFrom) <= 1 && (await page.locator(".reader-back").count()) === 0, `${followedFrom} ← ${returnedTo}`);

    // Spec: LIB-47
    const selectIn = (paragraph, words) =>
      page.evaluate(
        ([paragraph, words]) => {
          const p = [...document.querySelectorAll(".html-reader p")].find((x) => (x.textContent ?? "").startsWith(paragraph));
          const t = p?.firstChild;
          if (!p || !(t instanceof Text)) return false;
          p.scrollIntoView({ block: "center" });
          const start = t.data.indexOf(words);
          const r = document.createRange();
          r.setStart(t, start);
          r.setEnd(t, start + words.length);
          const sel = window.getSelection();
          sel?.removeAllRanges();
          sel?.addRange(r);
          return true;
        },
        [paragraph, words],
      );
    await selectIn("Model, paragraph 3:", "the encoder maps an input sequence");
    await page.locator(".passage-pick").waitFor({ timeout: 3000 });
    check("a passage selected in the text is offered for marking", await page.locator(".passage-pick").isVisible());
    await page.locator(".passage-pick").click();
    await page.locator(".passage-note").waitFor({ timeout: 3000 });
    await page.locator(".passage-note").fill("Compare with the RNN encoders");
    await page.locator(".passage-popover").getByRole("button", { name: "Done" }).click();
    await page.waitForTimeout(800);
    const markRows = await q("SELECT id, exact, prefix, note FROM library_marks");
    const markedIn = await page.evaluate(() => {
      const m = document.querySelector(".html-reader mark.passage-mark");
      return m ? { text: m.textContent, in: m.closest("p")?.textContent?.slice(0, 20) } : null;
    });
    check(
      "marking keeps it with its note, marked in the text where it was chosen among the same words elsewhere",
      markRows.length === 1 && markRows[0].exact === "the encoder maps an input sequence" && markRows[0].note === "Compare with the RNN encoders" && markedIn?.text === "the encoder maps an input sequence" && markedIn?.in === "Model, paragraph 3: ",
      JSON.stringify({ markRows, markedIn }),
    );
    await selectIn("Attention, paragraph 2:", "continuous representations");
    await page.locator(".passage-pick").waitFor({ timeout: 3000 });
    await page.keyboard.press("Control+Shift+M");
    await page.locator(".passage-note").waitFor({ timeout: 3000 });
    await page.keyboard.press("Escape");
    await page.waitForTimeout(600);
    check("the keys mark a selected passage too", (await q("SELECT count(*) AS n FROM library_marks"))[0].n === 2);
    await page.reload();
    await page.waitForTimeout(1800);
    check("marks are there when the text opens again", (await page.locator(".html-reader mark.passage-mark").count()) === 2);
    await page.locator(".html-reader mark.passage-mark", { hasText: "the encoder maps" }).click();
    await page.locator(".passage-note").waitFor({ timeout: 3000 });
    check("opening a mark shows its note", (await page.locator(".passage-note").inputValue()) === "Compare with the RNN encoders");
    await page.keyboard.press("Escape");

    // Spec: HOME-9
    await page.locator(".nav-main a", { hasText: "Home" }).click();
    await page.locator(".home-screen").waitFor({ timeout: 5000 });
    await page.waitForTimeout(1200);
    const passageCard = page.locator(".home-revisit-card", { hasText: "the encoder maps an input sequence" });
    const cardText = (await passageCard.count()) === 1 ? await passageCard.innerText() : "";
    check("the start page lists a marked passage with its item and note", cardText.includes("Attention Is All You Need") && cardText.includes("Compare with the RNN encoders"), cardText);
    await passageCard.click();
    await page.waitForURL(/\/library\/lib_.*#mark_/, { timeout: 5000 });
    await page.waitForTimeout(1500);
    const markAt = await page.evaluate(() => {
      const s = document.querySelector(".html-pages");
      const m = document.querySelector(".html-reader mark.passage-mark[id]");
      if (!s || !m) return null;
      const box = s.getBoundingClientRect();
      const r = m.getBoundingClientRect();
      return { top: r.top - box.top, height: box.height, text: m.textContent };
    });
    check(
      "and opening it goes to the passage in the text",
      markAt !== null && markAt.top > 0 && markAt.top < markAt.height && /encoder maps|continuous/.test(markAt.text ?? ""),
      JSON.stringify(markAt),
    );
    await page.locator(".html-reader mark.passage-mark", { hasText: "continuous representations" }).click();
    await page.locator(".passage-popover").getByRole("button", { name: "Clear mark" }).click();
    await page.waitForTimeout(800);
    check("clearing a mark takes it away", (await q("SELECT count(*) AS n FROM library_marks"))[0].n === 1 && (await page.locator(".html-reader mark.passage-mark").count()) === 1);

    // Spec: ATL-10
    const before2 = (await (await fetch(`${FAKE}/fake-requests`)).json()).length;
    await chat([{ tools: [{ name: "read_section", arguments: { item_id: arx?.id, section_id: "S2.SS1" } }] }, { text: "It's about attention." }]);
    await page.getByRole("button", { name: "Discuss" }).click();
    await page.waitForURL(/\/page\/blk_/);
    await page.waitForTimeout(800);
    await page.locator(".chat-block textarea").first().fill("What is this section about?");
    await page.locator(".chat-block textarea").first().press("Enter");
    await page.waitForTimeout(2500);
    const toolMsgs = JSON.stringify(((await (await fetch(`${FAKE}/fake-requests`)).json()).slice(before2)[1]?.messages ?? []).filter((m) => m.role === "tool"));
    check("the assistant reads a linked paper's HTML section with its maths as LaTeX", toolMsgs.includes("softmax}(QK^{T})V"), toolMsgs.slice(0, 300));

    // Spec: AI-7
    await chat([{ text: "Attention weighs every word against every other, and", cut: true }]);
    await page.locator(".chat-block textarea").first().fill("And then?");
    await page.locator(".chat-block textarea").first().press("Enter");
    await page.waitForTimeout(2000);
    const lastAsk = (await (await fetch(`${FAKE}/fake-requests`)).json()).at(-1);
    check("the assistant asks for at most its share of tokens", lastAsk?.max_tokens === 16000, JSON.stringify(lastAsk?.max_tokens));
    check("and an answer cut off there says so", (await page.locator(".chat-block").first().innerText()).includes("Cut off: the answer reached the most it may run to"));

    // Spec: LIB-23
    await page.goto(APP + "/library");
    await page.waitForTimeout(600);
    await page.getByRole("button", { name: "Add to library" }).click();
    await page.getByLabel("arXiv number or web address").fill("https://arxiv.org/abs/1706.03762");
    await page.getByRole("button", { name: "Add from arXiv" }).click();
    await page.waitForURL(/\/library\/lib_/, { timeout: 15000 });
    check("adding it again opens the one already there", page.url().includes(arx?.id) && (await q("SELECT count(*) AS n FROM library_items WHERE arxiv_id = '1706.03762'"))[0].n === 1);

    // Spec: LNK-4, LNK-5, LNK-6
    await page.goto(url);
    await page.waitForTimeout(1200);
    await caretAtEnd(page.locator(".bn-editor h1"));
    await page.keyboard.press("Enter");
    await page.keyboard.type("Read @Attention");
    await page.waitForTimeout(800);
    // The page the assistant discussion made above matches too; choose the paper.
    await page.locator(".bn-suggestion-menu").getByText("Attention Is All You Need", { exact: true }).click();
    await page.waitForTimeout(1500);
    check("a link to a library item shows its title", (await page.locator(".library-link").allInnerTexts()).join() === "Attention Is All You Need");
    const linking = (await q(`SELECT id, content FROM blocks WHERE deleted_at IS NULL AND content LIKE '%libraryLink%'`))[0];
    check("it's stored by the item's id", linking?.content.includes(`"itemId":"${arx?.id}"`), linking?.content);
    await page.keyboard.press("Enter");
    await page.keyboard.type("@Attention");
    await page.waitForTimeout(800);
    const offered = await page.locator(".bn-suggestion-menu").innerText().catch(() => "");
    if (process.env.CHECK_SHOTS) await page.screenshot({ path: join(process.env.CHECK_SHOTS, "link-menu.png") });
    check("the link menu names the pages that link to an item already", /linked from [^\n]*Simple types/.test(offered), offered);
    await page.keyboard.press("Escape");
    await page.waitForTimeout(1200);
    await page.goto(APP + "/library/" + arx?.id + "?view=pdf");
    await openDetails();
    await page.locator(".item-linked-from").waitFor({ timeout: 5000 }).catch(() => undefined);
    check("an item lists the pages that link to it", (await page.locator(".item-linked-from").innerText().catch(() => "")).includes("Simple types"));
    if (process.env.CHECK_SHOTS) await page.screenshot({ path: join(process.env.CHECK_SHOTS, "linked-from.png") });
    await page.locator(".item-linked-from a", { hasText: "Simple types" }).first().click();
    await page.waitForURL(/\/page\//);
    check("and opens the page at the linking block", page.url() === `${url}#${linking?.id}`, page.url());
    // Spec: SYN-26
    check("the sidebar says how this device stands in sync", (await page.locator(".sidebar-sync").innerText().catch(() => "")).includes("Only on this device"));
    await page.goto(APP + "/library");
    await page.waitForTimeout(600);
    await page.getByRole("button", { name: "Add to library" }).click();
    await page.getByLabel("arXiv number or web address").fill("2101.99999");
    await page.getByRole("button", { name: "Add from arXiv" }).click();
    await page.waitForTimeout(1500);
    check("an unknown number says so", (await page.locator(".library-problem").innerText()).includes("arXiv doesn't know 2101.99999"));

    // Spec: LIB-28
    await fetch(`${FAKE}/fake-model`, {
      method: "POST",
      body: JSON.stringify({
        answer: {
          title: "The model's title",
          authors: [
            { name: "Grace Hopper", institutions: ["Example Labs"] },
            { name: "Ada Lovelace", institutions: [] },
          ],
          year: 1999,
          kind: "book",
        },
      }),
    });
    await page.goto(APP + "/library");
    await page.waitForTimeout(600);
    await page.getByRole("button", { name: "Add to library" }).click();
    await page.getByLabel("arXiv number or web address").fill("blog.example.com/posts/on-compilers");
    await page.getByRole("button", { name: "Add", exact: true }).click();
    await page.waitForURL(/\/library\/lib_/, { timeout: 15000 });
    await page.waitForTimeout(2500);
    const post = (await q("SELECT i.id, i.title, i.year, i.kind, i.authors, i.filename, h.html, h.source_url FROM library_items i JOIN library_html h ON h.item_id = i.id WHERE i.kind = 'post'"))[0];
    check("a blog post comes by its address, a post, with the title, byline and date its page gives", post?.title === "On Compilers" && post?.kind === "post" && post?.year === 2024 && post?.authors === "Grace Hopper, Ada Lovelace", JSON.stringify({ ...post, html: undefined }));
    check("kept with the address it was read at", post?.source_url === "https://blog.example.com/posts/on-compilers/" && post?.filename === post?.source_url);
    check("its text without the site's navigation, side bars, footer or scripts", post?.html.includes("Parsing, paragraph 6") && !post?.html.includes("Archive") && !post?.html.includes("Related posts") && !post?.html.includes("Privacy") && !post?.html.includes("<script") && !post?.html.includes("evil"), post?.html.slice(0, 400));
    check("its figure inside it, its maths as MathML once, its video a link", post?.html.includes('src="data:image/png;base64,') && post?.html.includes('alttext="O(n)"') && !post?.html.includes("O(n) drawn") && post?.html.includes('href="https://blog.example.com/media/talk.mp4"') && !post?.html.includes("<video"));
    const postAuthors = await q(`SELECT p.name, i.name AS inst FROM authorships s JOIN people p ON p.id = s.person_id LEFT JOIN affiliations a ON a.authorship_id = s.id LEFT JOIN institutions i ON i.id = a.institution_id WHERE s.item_id = '${post?.id}' ORDER BY s.position`);
    check("the byline's authors stand, with the institutions the model read", postAuthors.map((a) => `${a.name}/${a.inst}`).join(", ") === "Grace Hopper/Example Labs, Ada Lovelace/null", JSON.stringify(postAuthors));
    await openDetails();
    check("it opens as text, its sections as its contents, its site linked", (await page.locator(".html-reader").innerText()).includes("Front ends") && (await page.locator(".item-meta a", { hasText: "blog.example.com" }).count()) === 1);
    if (!(await page.locator(".toc-panel").isVisible())) await page.locator(".toc-toggle").click();
    const postToc = await page.locator(".toc").innerText();
    check("the contents are its sections, not its title", postToc.includes("Front ends") && postToc.includes("Back ends") && !postToc.includes("On Compilers"), postToc);
    await page.goto(APP + "/library");
    await page.waitForTimeout(600);
    check("the library lists it as a blog post from its site", (await page.locator(".library-row", { hasText: "On Compilers" }).innerText()).includes("Blog post · blog.example.com"));
    await page.getByRole("button", { name: "Add to library" }).click();
    await page.getByLabel("arXiv number or web address").fill("https://blog.example.com/posts/on-compilers#front-ends");
    await page.getByRole("button", { name: "Add", exact: true }).click();
    await page.waitForURL(/\/library\/lib_/, { timeout: 15000 });
    check("adding its address again opens the one already there", page.url().includes(post?.id) && (await q("SELECT count(*) AS n FROM library_items WHERE kind = 'post'"))[0].n === 1, page.url());

    // A page that builds itself: an empty shell until it's rendered.
    await fetch(`${FAKE}/fake-model`, {
      method: "POST",
      body: JSON.stringify({ answer: { title: "Ignored", authors: [{ name: "Lin Wei", institutions: ["Spa Inc."] }], year: 2026, kind: "paper" } }),
    });
    await page.goto(APP + "/library");
    await page.waitForTimeout(600);
    await page.getByRole("button", { name: "Add to library" }).click();
    await page.getByLabel("arXiv number or web address").fill("https://spa.example.com/blog/loops");
    await page.getByRole("button", { name: "Add", exact: true }).click();
    await page.waitForURL(/\/library\/lib_/, { timeout: 15000 });
    await page.waitForTimeout(2500);
    const spa = (await q("SELECT i.id, i.title, i.year, i.kind, i.authors, h.html FROM library_items i JOIN library_html h ON h.item_id = i.id WHERE h.source_url = 'https://spa.example.com/blog/loops'"))[0];
    const renders = await (await fetch(`${FAKE}/fake-web`)).json();
    check("a page that builds itself is rendered and read", renders.includes("https://spa.example.com/blog/loops") && spa?.html.includes("Gates, paragraph 6") && spa?.html.includes('src="data:image/png;base64,'), JSON.stringify({ ...spa, html: spa?.html.slice(0, 300) }));
    check("its title the heading that holds the page's short one; what the page doesn't give, the model's", spa?.title === "Spa 2: Loops All the Way" && spa?.kind === "post" && spa?.year === 2026 && spa?.authors === "Lin Wei", JSON.stringify({ ...spa, html: undefined }));
    const spaRequest = JSON.stringify((await (await fetch(`${FAKE}/fake-requests`)).json()).at(-1));
    check("the model reads the post and the page around it (where its date is)", spaRequest.includes("blog post in my library") && spaRequest.includes("Looping, paragraph 1") && spaRequest.includes("2026-11-23"), spaRequest.slice(0, 300));
    await page.goto(APP + "/library");
    await page.waitForTimeout(600);
    await page.getByRole("button", { name: "Add to library" }).click();
    await page.getByLabel("arXiv number or web address").fill("https://nowhere.example.net/post");
    await page.getByRole("button", { name: "Add", exact: true }).click();
    await page.waitForTimeout(1500);
    check("an address that can't be reached says so", (await page.locator(".library-problem").innerText()).includes("couldn't fetch https://nowhere.example.net/post"), await page.locator(".library-problem").innerText());

    // Spec: LIB-29
    await page.goto(APP + "/library");
    await page.waitForTimeout(600);
    await page.getByRole("button", { name: "Add to library" }).click();
    await page.getByLabel("arXiv number or web address").fill("https://papers.example.com/files/on-loops.pdf");
    await page.getByRole("button", { name: "Add", exact: true }).click();
    await page.waitForURL(/\/library\/lib_/, { timeout: 15000 });
    await page.waitForTimeout(2000);
    const fromPdf = (await q("SELECT i.kind, i.filename, length(f.data) AS pdf FROM library_items i LEFT JOIN library_files f ON f.item_id = i.id WHERE i.filename = 'on-loops.pdf'"))[0];
    check("an address that serves a PDF adds that PDF, as adding the file would", fromPdf?.pdf > 1000 && (fromPdf?.kind === "paper" || fromPdf?.kind === "book"), JSON.stringify(fromPdf));
    // Spec: AI-7
    const detailsAsk = (await (await fetch(`${FAKE}/fake-requests`)).json()).at(-1);
    check("reading its details asks for at most their share of tokens", detailsAsk?.max_tokens === 4000, JSON.stringify(detailsAsk?.max_tokens));
    // Spec: LIB-29, LIB-30
    // A PDF shared from GitHub is the address of GitHub's page for it: the file itself is added.
    await fetch(`${FAKE}/fake-share`, { method: "POST", body: JSON.stringify({ text: "https://github.com/example/papers/blob/main/loops/paper.pdf" }) });
    await page.goto(APP + "/settings");
    await page.waitForURL(/\/library\/lib_/, { timeout: 15000 });
    await page.waitForTimeout(1500);
    const fromGithub = (await q("SELECT i.id, i.kind, length(f.data) AS pdf FROM library_items i LEFT JOIN library_files f ON f.item_id = i.id WHERE i.filename = 'paper.pdf'"))[0];
    check("a code host's page for a PDF adds the PDF itself, not the page", fromGithub?.pdf > 1000 && fromGithub?.kind !== "post" && page.url().includes(fromGithub?.id), JSON.stringify({ fromGithub, url: page.url() }));

    // Spec: LIB-30
    // Shared from another app. The app takes shares as it starts: an address with words around it.
    await fetch(`${FAKE}/fake-share`, { method: "POST", body: JSON.stringify({ text: "On compilers, a good read: https://blog.example.com/posts/on-compilers#back-ends.", subject: "On Compilers" }) });
    await page.goto(APP + "/settings");
    await page.waitForURL(/\/library\/lib_/, { timeout: 15000 });
    check("a shared address opens the library and is added as if typed there (this one is in already, so it opens)", page.url().includes(post?.id) && (await q("SELECT count(*) AS n FROM library_items WHERE kind = 'post'"))[0].n === 2, page.url());
    // A PDF shared while the app runs: taken when the app comes back to the front.
    const sharedPdf = readFileSync(join(__dirname, "fixtures", "with-contents.pdf")).toString("base64");
    await page.goto(APP + "/settings");
    await page.waitForTimeout(600);
    await fetch(`${FAKE}/fake-share`, { method: "POST", body: JSON.stringify({ files: [{ name: "Shared Contents.pdf", type: "application/pdf", size: 1, data: sharedPdf }] }) });
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await page.waitForURL(/\/library\/lib_/, { timeout: 15000 });
    await page.waitForTimeout(1500);
    const shared = (await q("SELECT i.id, i.filename, length(f.data) AS pdf FROM library_items i JOIN library_files f ON f.item_id = i.id WHERE i.filename = 'Shared Contents.pdf'"))[0];
    check("a shared PDF is added as uploading it would, and opens", shared?.pdf > 1000 && page.url().includes(shared?.id), JSON.stringify({ shared, url: page.url() }));
    // Spec: LIB-2, LIB-37, LIB-38, LIB-39
    // An EPUB, added as a file: its HTML version made from it, the EPUB kept, its metadata standing.
    await fetch(`${FAKE}/fake-model`, {
      method: "POST",
      body: JSON.stringify({ answer: { title: "The model's title", authors: [{ name: "Ada Example", institutions: ["Analytical Society"] }], year: 1999, kind: "book" } }),
    });
    await page.goto(APP + "/library");
    await page.waitForTimeout(600);
    await page.locator("input[type=file]").setInputFiles({ name: "Of Gears and Levers.epub", mimeType: "application/epub+zip", buffer: makeEpub() });
    await page.waitForURL(/\/library\/lib_/, { timeout: 15000 });
    await page.waitForTimeout(2500);
    const book = (await q("SELECT i.id, i.title, i.authors, i.year, i.kind, i.toc, h.html, length(e.data) AS epub FROM library_items i JOIN library_html h ON h.item_id = i.id JOIN library_epubs e ON e.item_id = i.id WHERE i.filename = 'Of Gears and Levers.epub'"))[0];
    check("an EPUB is added with its HTML version and the EPUB itself kept", book?.epub > 500 && typeof book?.html === "string", JSON.stringify({ ...book, html: undefined }));
    check("its title, authors and year come from its metadata, over the model's (its editor isn't an author)", book?.title === "Of Gears and Levers" && book?.year === 1871 && book?.authors === "Ada Example" && book?.kind === "book", JSON.stringify({ ...book, html: undefined, toc: undefined }));
    const bookAuthors = await q(`SELECT p.name, i.name AS inst FROM authorships s JOIN people p ON p.id = s.person_id LEFT JOIN affiliations a ON a.authorship_id = s.id LEFT JOIN institutions i ON i.id = a.institution_id WHERE s.item_id = '${book?.id}'`);
    check("with the institutions the model read", bookAuthors.map((a) => `${a.name}/${a.inst}`).join() === "Ada Example/Analytical Society", JSON.stringify(bookAuthors));
    const bookAsk = JSON.stringify((await (await fetch(`${FAKE}/fake-requests`)).json()).at(-1));
    check("the model reads the beginning of its text, told what its metadata gives", bookAsk.includes("The beginning of an EPUB") && bookAsk.includes("Of Gears and Levers") && bookAsk.includes("chapter one paragraph one"), bookAsk.slice(0, 300));
    check("its chapters in reading order, the one that isn't well-formed too", book?.html.indexOf("chapter one paragraph one") < book?.html.indexOf("chapter two paragraph one") && book?.html.indexOf("chapter one") > 0);
    check("its picture inside it, its maths kept, nothing that runs", book?.html.includes('src="data:image/png;base64,') && book?.html.includes("<math") && !book?.html.includes("<script") && !book?.html.includes("evil"));
    check("links between its chapters lead inside the text; links out stay", book?.html.includes('href="#c1-fulcrum"') && book?.html.includes('href="#c0-teeth"') && book?.html.includes('href="https://example.com/levers"'));
    const bookToc = JSON.parse(book?.toc ?? "[]");
    check(
      "its own contents are the item's, an entry inside a chapter included",
      bookToc.length === 2 && bookToc[0].title === "I. Gears" && bookToc[0].children[0]?.title === "On teeth" && bookToc[1].title === "II. Levers" && bookToc.every((e) => e.anchor),
      book?.toc,
    );
    check("it opens as text", (await page.locator(".html-reader").innerText()).includes("A gear turns another"));
    if (!(await page.locator(".toc-panel").isVisible())) await page.locator(".toc-toggle").click();
    const bookTocText = await page.locator(".toc").innerText();
    check("its contents show beside it", ["I. Gears", "On teeth", "II. Levers"].every((t) => bookTocText.includes(t)), bookTocText);
    await page.locator(".toc-entry", { hasText: "II. Levers" }).click();
    await page.waitForTimeout(900);
    check("choosing an entry goes there, and the address holds it", page.url().endsWith(`#${bookToc[1]?.anchor}`) && (await page.locator(".toc-entry.active").innerText()).includes("II. Levers"), page.url());

    // Spec: LIB-40
    const itemsBefore = (await q("SELECT count(*) AS n FROM library_items"))[0].n;
    await page.goto(APP + "/library");
    await page.waitForTimeout(600);
    await page.locator("input[type=file]").setInputFiles({ name: "Locked.epub", mimeType: "application/epub+zip", buffer: makeEpub({ locked: true }) });
    await page.waitForTimeout(2000);
    check("an EPUB locked with DRM is refused, and says so", (await page.locator(".library-problem").innerText().catch(() => "")).includes("locked with DRM"), await page.locator(".library-problem").innerText().catch(() => ""));
    check("and nothing of it is added", (await q("SELECT count(*) AS n FROM library_items"))[0].n === itemsBefore && (await q("SELECT count(*) AS n FROM library_epubs"))[0].n === 1);

    // Spec: LIB-30
    await page.goto(APP + "/settings");
    await page.waitForTimeout(600);
    await fetch(`${FAKE}/fake-share`, { method: "POST", body: JSON.stringify({ files: [{ name: "Shared Gears.epub", type: "application/epub+zip", size: 1, data: makeEpub().toString("base64") }] }) });
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await page.waitForURL(/\/library\/lib_/, { timeout: 15000 });
    await page.waitForTimeout(1500);
    const sharedBook = (await q("SELECT i.id, length(e.data) AS epub FROM library_items i JOIN library_epubs e ON e.item_id = i.id WHERE i.filename = 'Shared Gears.epub'"))[0];
    check("a shared EPUB is added as uploading it would, and opens", sharedBook?.epub > 500 && page.url().includes(sharedBook?.id), JSON.stringify({ sharedBook, url: page.url() }));

    // Spec: LIB-8
    await page.getByRole("button", { name: "More for this item" }).click();
    await page.getByRole("menuitem", { name: "Remove from the library" }).click();
    await page.getByRole("menuitem", { name: "Really remove it?" }).click();
    await page.waitForURL(/\/library$/);
    const bookLeft = await q(`SELECT (SELECT count(*) FROM library_items WHERE id = '${sharedBook?.id}') AS items, (SELECT count(*) FROM library_epubs WHERE item_id = '${sharedBook?.id}') AS epubs, (SELECT count(*) FROM library_html WHERE item_id = '${sharedBook?.id}') AS html`);
    check("removing an item added from an EPUB removes the EPUB and its text", bookLeft[0].items === 0 && bookLeft[0].epubs === 0 && bookLeft[0].html === 0, JSON.stringify(bookLeft));

    // Spec: LIB-31, LIB-32
    // A Hacker News thread, by its address: the story and every comment, nested.
    const hn = (items) => fetch(`${FAKE}/fake-hn`, { method: "POST", body: JSON.stringify({ items }) });
    const story = { id: 4242, type: "story", by: "pg", time: 1764000000, title: "Show HN: Loops all the way", url: "https://blog.example.com/posts/on-compilers", score: 120, descendants: 3, kids: [4300, 4301] };
    const ada = { id: 4300, type: "comment", by: "ada", parent: 4242, time: 1764000100, text: "Loved it.<p>A second thought, see <a href=\"https://news.ycombinator.com/item?id=4302\">below</a>.", kids: [4302] };
    const bob = { id: 4301, type: "comment", by: "bob", parent: 4242, time: 1764000200, text: "Hmm, <i>maybe</i>." };
    const cy = { id: 4302, type: "comment", by: "cy", parent: 4300, time: 1764000300, text: "Agreed." };
    await hn([story, ada, bob, cy]);
    await page.goto(APP + "/library");
    await page.waitForTimeout(600);
    await page.getByRole("button", { name: "Add to library" }).click();
    await page.getByLabel("arXiv number or web address").fill("https://news.ycombinator.com/item?id=4242");
    check("a Hacker News address is offered as one", (await page.getByRole("button", { name: "Add from Hacker News" }).count()) === 1);
    await page.getByRole("button", { name: "Add from Hacker News" }).click();
    await page.waitForURL(/\/library\/lib_/, { timeout: 15000 });
    await page.waitForTimeout(1200);
    const thread = (await q("SELECT id, kind, title, filename FROM library_items WHERE kind = 'thread'"))[0];
    const kept = await q(`SELECT source_id FROM thread_comments WHERE item_id = '${thread?.id}' ORDER BY source_id`);
    check(
      "the thread is kept whole: its story and every comment",
      thread?.title === "Show HN: Loops all the way" && thread?.filename === "https://news.ycombinator.com/item?id=4242" && kept.map((r) => r.source_id).join(",") === "4242,4300,4301,4302" && page.url().includes(thread?.id),
      JSON.stringify({ thread, kept }),
    );
    const head = await page.locator(".thread-story").innerText();
    check("it reads as the site shows it: the story, its link, its comments nested under what they answer", head.includes("120 points") && head.includes("by pg") && head.includes("3 comments") && head.includes("blog.example.com") && (await page.locator("#c4300 #c4302").count()) === 1 && (await page.locator("#c4300 .thread-author").first().innerText()) === "ada", head);
    await page.locator("#c4300 > .thread-comment-head .thread-fold").click();
    check("a comment's replies fold away", (await page.locator("#c4302").count()) === 0 && (await page.locator("#c4300 .thread-hidden").innerText()) === "1 reply");
    await page.locator("#c4300 > .thread-comment-head .thread-fold").click();

    // Spec: LIB-33, LIB-34, LIB-35
    // On the site: ada deletes hers, bob edits his, cy's is removed, dee answers.
    const dee = { id: 4303, type: "comment", by: "dee", parent: 4242, time: 1764000400, text: "Late to this." };
    await hn([
      { ...story, descendants: 4, kids: [4300, 4301, 4303] },
      { id: 4300, type: "comment", parent: 4242, time: 1764000100, deleted: true, kids: [4302] },
      { ...bob, text: "Hmm, <i>maybe</i> not." },
      { ...cy, dead: true },
      dee,
    ]);
    await page.getByRole("button", { name: "Check now" }).click();
    await page.waitForTimeout(1500);
    const status = await page.locator(".thread-status").innerText();
    check("asked, it looks again and says what it found", status.includes("1 new comment") && status.includes("1 edited") && status.includes("2 gone from the site") && status.includes("Checked just now"), status);
    check(
      "a deleted comment stays as it was, marked",
      (await page.locator("#c4300 > .thread-text").innerText()).includes("Loved it.") && (await page.locator("#c4300 > .thread-comment-head .thread-badge.gone").innerText()) === "deleted on Hacker News" && (await page.locator("#c4300 #c4302 .thread-badge.gone").innerText()) === "removed on Hacker News",
    );
    check("an edited one shows its latest text", (await page.locator("#c4301 > .thread-text").innerText()) === "Hmm, maybe not.");
    await page.locator("#c4301 .thread-badge.edited").click();
    const earlier = await page.locator("#c4301 .thread-versions").innerText();
    check("and every earlier text seen, beside it", (await page.locator("#c4301 .thread-badge.edited").innerText()).includes("1 earlier text") && earlier.includes("Hmm, maybe.") && earlier.includes("Seen"), earlier);
    // Opened again: what arrived since it was last opened here is new.
    await page.goto(`${APP}/library/${thread?.id}`);
    await page.waitForTimeout(1200);
    check("opened again, what arrived since it was last opened is marked new", (await page.locator("#c4303.new .thread-badge.new").count()) === 1 && (await page.locator(".thread-comment.new").count()) === 1 && (await page.locator(".thread-status").innerText()).includes("1 new since you last opened it"));
    check("and, just checked, it isn't fetched again", (await q("SELECT count(*) AS n FROM diagnostics WHERE message LIKE 'Started: Looking for new comments%'"))[0].n === 1);
    // A link to a comment of the thread moves within it.
    await page.locator("#c4300 > .thread-text a", { hasText: "below" }).click();
    await page.waitForTimeout(500);
    // The thread is short enough to show whole: the comment is in view, and the app stays on the thread.
    check(
      "a link to one of its comments goes to it, in the app",
      page.url().includes(thread?.id) && (await page.locator("#c4302").evaluate((el) => {
        const r = el.getBoundingClientRect();
        const s = el.closest(".thread-scroll").getBoundingClientRect();
        return r.top >= s.top - 1 && r.top < s.bottom;
      })),
      page.url(),
    );

    // Spec: LIB-30, LIB-31
    // Shared, a comment's address (with the article's beside it) opens the thread kept, at the comment.
    await fetch(`${FAKE}/fake-share`, { method: "POST", body: JSON.stringify({ text: "https://blog.example.com/posts/on-compilers via https://news.ycombinator.com/item?id=4303" }) });
    await page.goto(APP + "/settings");
    await page.waitForURL(/\/library\/lib_.*#c4303$/, { timeout: 15000 });
    await page.waitForTimeout(800);
    check(
      "a shared comment's address opens its thread, kept once, at that comment",
      page.url().includes(thread?.id) && (await q("SELECT count(*) AS n FROM library_items WHERE kind = 'thread'"))[0].n === 1 && (await q("SELECT count(*) AS n FROM library_items WHERE kind = 'post'"))[0].n === 2,
      page.url(),
    );
    if (process.env.CHECK_SHOTS) {
      await page.setViewportSize({ width: 400, height: 860 });
      await page.goto(`${APP}/library/${thread?.id}`);
      await page.waitForTimeout(1000);
      await page.screenshot({ path: join(process.env.CHECK_SHOTS, "thread-phone.png") });
      await page.setViewportSize({ width: 1200, height: 800 });
    }

    // What can't be added says why, in the library.
    await fetch(`${FAKE}/fake-share`, { method: "POST", body: JSON.stringify({ files: [{ name: "Huge.pdf", type: "application/pdf", size: 200000000 }] }) });
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await page.waitForURL(/\/library$/, { timeout: 15000 });
    await page.waitForTimeout(800);
    const tooLarge = await page.locator(".library-problem").allInnerTexts();
    check("a shared PDF over the limit says so", tooLarge.join(" ").includes("Huge.pdf is larger than 100 MB."), JSON.stringify(tooLarge));
    await fetch(`${FAKE}/fake-share`, { method: "POST", body: JSON.stringify({ text: "Just some words" }) });
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await page.waitForTimeout(800);
    const shareProblems = await page.locator(".library-problem").allInnerTexts();
    check("a shared text without an address says so, and shows in the field", shareProblems.join(" ").includes("no web address or arXiv number") && (await page.getByLabel("arXiv number or web address").inputValue()) === "Just some words", JSON.stringify(shareProblems));
    await page.waitForTimeout(1500);
    const shareNotes = await q("SELECT message FROM diagnostics WHERE source = 'share' ORDER BY id");
    check("each share is noted in the diagnostics", shareNotes.length >= 4 && shareNotes.some((n) => n.message.includes("Shared Contents.pdf")), JSON.stringify(shareNotes));

    // Spec: LIB-25
    await page.setViewportSize({ width: 390, height: 800 });
    await page.goto(`${APP}/library/${arx?.id}`);
    await page.waitForTimeout(1500);
    check("on a phone it opens as text", await page.locator(".html-reader").isVisible());
    if (process.env.CHECK_SHOTS) await page.screenshot({ path: join(process.env.CHECK_SHOTS, "phone-text.png") });
    // Spec: LIB-25
    const titleWidth = (await page.locator(".library-item-title").boundingBox())?.width ?? 0;
    check("with room for its title in the bar", titleWidth > 150, String(titleWidth));
    const figure = await page.locator('.html-reader img[alt="The Transformer"]').boundingBox();
    check("and its figures fit the screen", figure !== null && figure.width <= 390 && figure.height < 600, JSON.stringify(figure));
    const wide = await page.evaluate(() => {
      const s = document.querySelector(".html-pages");
      const t = document.querySelector(".html-reader figure.ltx_table");
      const next = t?.nextElementSibling;
      return s && t && next ? { scroll: s.scrollWidth, client: s.clientWidth, tableEnd: t.getBoundingClientRect().bottom, nextStart: next.getBoundingClientRect().top } : null;
    });
    check("a table LaTeX resized neither pushes the text sideways nor lies over what follows", wide !== null && wide.scroll <= wide.client && wide.tableEnd <= wide.nextStart + 1, JSON.stringify(wide));
    // Spec: LIB-45
    check("what's read has the room under the bar: who wrote it and what links to it wait under Details", (await page.locator(".item-head").count()) === 0);
    await openDetails();
    check("and show there", await page.locator(".item-head .item-authors").waitFor({ timeout: 5000 }).then(() => true, () => false));
    // Spec: PPL-8
    const authorsLine = page.locator(".item-head .item-authors");
    check(
      "its authors are a line of names, the rest of a long list on asking",
      (await authorsLine.locator("a").count()) === 3 && (await authorsLine.innerText()).includes("and 2 more") && !(await authorsLine.innerText()).includes("Google"),
      await authorsLine.innerText(),
    );
    await authorsLine.getByRole("button", { name: "and 2 more" }).click();
    check("and all of them, with their institutions, when asked", (await authorsLine.innerText()).includes("Llion Jones") && (await authorsLine.innerText()).includes("Google Research"), await authorsLine.innerText());
    await authorsLine.getByRole("button", { name: "Less" }).click();
    await authorsLine.locator("a").first().click();
    await page.waitForURL(/\/library\/people\/person_/, { timeout: 5000 });
    check("each name leads to what else the library has of theirs", (await page.locator(".screen").innerText()).includes("Attention Is All You Need"));
    // Spec: LIB-19
    await page.goto(`${APP}/library/${arx?.id}`);
    await page.waitForTimeout(1500);
    const scrollText = async (by) => {
      await page.locator(".html-pages").evaluate((s, d) => s.scrollBy(0, d), by);
      await page.waitForTimeout(400);
    };
    await scrollText(300);
    await scrollText(300);
    if (process.env.CHECK_SHOTS) await page.screenshot({ path: join(process.env.CHECK_SHOTS, "phone-text-reading.png") });
    check("reading down as text, what's around it steps aside", (await page.evaluate(() => document.documentElement.classList.contains("pdf-reading"))) && !(await page.locator(".library-item-bar").isVisible()) && !(await page.locator(".item-head").isVisible()));
    await scrollText(-200);
    check("and comes back on scrolling up", !(await page.evaluate(() => document.documentElement.classList.contains("pdf-reading"))) && (await page.locator(".library-item-bar").isVisible()));
    await page.setViewportSize({ width: 1200, height: 800 });

    // Spec: AUD-2, AUD-3, AUD-5, AUD-6, AUD-7
    await page.setViewportSize({ width: 1200, height: 800 });
    await fetch(`${FAKE}/fake-model`, {
      method: "POST",
      body: JSON.stringify({ answer: { paragraphs: ["Two point one. Attention.", "Scaled dot-product attention: softmax of Q K transpose, times V.", "Queries meet keys.", "Values are weighed."] } }),
    });
    const sentBefore = (await (await fetch(`${FAKE}/fake-requests`)).json()).length;
    // Listening from the paper's contents, beside its text.
    await page.goto(`${APP}/library/${arx?.id}?view=text`);
    await page.waitForTimeout(1500);
    if (!(await page.locator(".toc-panel").isVisible())) await page.locator(".toc-toggle").click();
    const beforeAny = await page.locator(".toc").innerText();
    check("the contents offer listening from each section read aloud, and from the beginning, but not from the bibliography", (await page.getByRole("button", { name: "Listen from “2.1 Attention”" }).count()) === 1 && (await page.getByRole("button", { name: "Listen from “Beginning”" }).count()) === 1 && (await page.getByRole("button", { name: "Listen from “References”" }).count()) === 0, beforeAny);
    await page.getByRole("button", { name: "Listen from “2.1 Attention”" }).click();
    await page.waitForTimeout(2500);
    const rec = (await q("SELECT id, kind, section, status, script, voice, speech_model FROM recordings"))[0];
    const recScript = JSON.parse(rec?.script ?? "{}");
    const titles = (recScript.chapters ?? []).map((c) => c.title);
    const attention = (recScript.chapters ?? []).findIndex((c) => c.key === "html:S2.SS1");
    check("a paper has one reading, the whole of it, its sections its chapters", rec?.kind === "verbatim" && rec?.section === null && rec?.status === "listening" && titles.includes("1 Introduction") && titles.at(-1) === "2.1 Attention" && !titles.includes("References"), JSON.stringify(titles));
    check("started at a section, it's made from there: the section's text written by the script model", recScript.chapters?.[attention]?.chunks?.[0]?.passages?.[1]?.startsWith("Scaled dot-product attention: softmax of Q K") && recScript.chapters?.[attention - 1]?.chunks?.[0]?.passages === null, rec?.script?.slice(0, 300));
    const scriptAsk = JSON.stringify((await (await fetch(`${FAKE}/fake-requests`)).json()).slice(sentBefore));
    check("the script model is told to keep the prose and say the maths", scriptAsk.includes("Keep every word of the prose exactly") && scriptAsk.includes("2.1 Attention") && scriptAsk.includes("softmax}(QK^{T})V"), scriptAsk.slice(0, 200));
    check("in the voice and speech model chosen", rec?.voice === "Charon" && rec?.speech_model === "google/gemini-3.1-flash-tts-preview");
    const piecesAt = async () => (await q(`SELECT id, hex(substr(data, 1, 4)) AS head FROM recording_pieces WHERE recording_id = '${rec?.id}' AND chapter = ${attention} ORDER BY id`));
    const firstPieces = await piecesAt();
    check("only what's ahead of the listener is made: a passage a piece, Opus in WebM, kept to sync", firstPieces.length === 2 && firstPieces.every((p) => p.head === "1A45DFA3"), JSON.stringify(firstPieces));

    // Spec: AUD-2, AUD-19
    check(
      "it plays from the section, without leaving the paper, the section heard marked in the contents",
      page.url().includes(`/library/${arx?.id}`) && (await page.locator(".mini-player-toggle").getAttribute("aria-label")) === "Pause" && (await page.locator(".toc-row.hearing").innerText()).includes("2.1 Attention"),
      page.url(),
    );
    await page.locator(".html-scroll, .html-view").first().evaluate((el) => {
      const s = el.querySelector(".html-pages") ?? el;
      s.scrollTop = 0;
    });
    await page.getByRole("button", { name: "Follow" }).click();
    await page.waitForTimeout(800);
    if (process.env.CHECK_SHOTS) await page.locator(".toc-panel").screenshot({ path: join(process.env.CHECK_SHOTS, "contents-listening.png") });
    check("asked to, the text follows the section heard", (await page.getByRole("button", { name: "Follow" }).getAttribute("aria-pressed")) === "true" && page.url().endsWith("#S2.SS1"), page.url());
    await page.locator(".html-view").hover();
    await page.mouse.wheel(0, -300);
    await page.waitForTimeout(400);
    check("until the author scrolls it", (await page.getByRole("button", { name: "Follow" }).getAttribute("aria-pressed")) === "false");
    // To the player, by what's playing.
    await page.locator(".mini-player-text").click();
    await page.waitForURL(/\/audio\/recording_/, { timeout: 10000 });
    await page.waitForTimeout(800);
    // From the section's start again, on the player's own contents.
    await page.locator(".toc-row", { hasText: "2.1 Attention" }).locator(".toc-entry").click();
    await page.waitForTimeout(600);

    // Spec: AUD-8, AUD-9, AUD-12
    check("the player plays it, from the section", (await page.getByRole("button", { name: "Pause" }).count()) === 1 && (await page.locator(".toc-row.hearing").innerText()).includes("2.1 Attention") && /#t=\d+$/.test(page.url()), page.url());
    await page.getByRole("radio", { name: "1.5×" }).click();
    check("at a speed chosen", (await page.getByRole("radio", { name: "1.5×" }).getAttribute("aria-checked")) === "true");
    // Spec: AUD-6
    // At 1.5× the two pieces made last four seconds; the rest is made as it's reached, and it plays on.
    await page.waitForTimeout(5500);
    const later = await piecesAt();
    check("what comes next is made as it's reached, and it plays on", later.length === 4 && (await page.getByRole("button", { name: "Pause" }).count()) === 1, `${later.length} pieces`);
    await page.getByRole("button", { name: "Pause" }).click();
    await page.waitForTimeout(600);
    const listened = await q(`SELECT position, piece FROM listening WHERE recording_id = '${rec?.id}'`);
    check("where it was left is kept, as a moment of a piece", listened[0]?.piece?.startsWith(`${rec?.id}.${attention}.0.`) && listened[0]?.position >= 0, JSON.stringify(listened));
    // Spec: AUD-18
    const modelAt = (recScript.chapters ?? []).findIndex((c) => c.key === "html:S2");
    check("a chapter all made says so", (await page.locator(".toc-row", { hasText: "2.1 Attention" }).getByRole("img", { name: "“2.1 Attention” is made" }).count()) === 1);
    await page.getByRole("button", { name: "Make “2 Model” now" }).click();
    await page.waitForTimeout(1500);
    check(
      "and a chapter not yet made can be made now, ahead of listening",
      (await page.getByRole("img", { name: "“2 Model” is made" }).count()) === 1 && (await q(`SELECT count(*) AS n FROM recording_pieces WHERE recording_id = '${rec?.id}' AND chapter = ${modelAt}`))[0].n === 4,
      String(modelAt),
    );
    if (process.env.CHECK_SHOTS) await page.locator(".recording-screen").screenshot({ path: join(process.env.CHECK_SHOTS, "chapters-made.png") });
    await page.locator(".toc-row .toc-entry").first().click();
    await page.waitForTimeout(800);
    check("a chapter goes to its start", (await page.locator(".player-times span").first().innerText()) === "0:00");
    await page.goto(`${APP}/audio/${rec?.id}#t=2`);
    await page.waitForTimeout(1800);
    check("an address with a moment opens the recording there", (await page.locator(".player-times span").first().innerText()) === "0:02", await page.locator(".player-times span").first().innerText());

    // Spec: AUD-2
    // Listening again, where it was left (from the paper's menu) or from its beginning, is the same reading.
    await page.goto(`${APP}/library/${arx?.id}?view=text`);
    await page.waitForTimeout(1500);
    await page.getByRole("button", { name: "More for this item" }).click();
    await page.getByRole("menuitem", { name: "Listen", exact: true }).click();
    await page.waitForTimeout(1500);
    const resumed = (await page.locator(".mini-player-toggle").getAttribute("aria-label")) === "Pause";
    if (!(await page.locator(".toc-panel").isVisible())) await page.locator(".toc-toggle").click();
    await page.getByRole("button", { name: "Listen from “Beginning”" }).click();
    await page.waitForTimeout(1200);
    await page.locator(".mini-player-text").click();
    await page.waitForURL(/\/audio\/recording_/, { timeout: 10000 });
    await page.waitForTimeout(600);
    check(
      "listening again, where it was left or from its beginning, is the same reading",
      resumed && page.url().includes(rec?.id) && (await q("SELECT count(*) AS n FROM recordings WHERE kind = 'verbatim'"))[0].n === 1 && (await page.locator(".player-times span").first().innerText()).startsWith("0:0"),
      page.url(),
    );
    await page.getByRole("button", { name: "Pause" }).click();

    // Spec: AUD-20
    // Listening from a section not made yet shows that it's being made until it plays.
    // "2 Model" is made by now: what was made of it goes, so it's to be made again.
    const scriptNow = JSON.parse((await q(`SELECT script FROM recordings WHERE id = '${rec?.id}'`))[0]?.script ?? "{}");
    const modelChapter = (scriptNow.chapters ?? []).findIndex((c) => c.key === "html:S2");
    const unmadeSection = scriptNow.chapters?.[modelChapter]?.title ?? null;
    await q(`DELETE FROM recording_pieces WHERE recording_id = '${rec?.id}' AND chapter = ${modelChapter}`);
    await fetch(`${FAKE}/fake-audio-hold`, { method: "POST", body: JSON.stringify({ hold: true }) });
    await page.goto(`${APP}/library/${arx?.id}?view=text`);
    await page.waitForTimeout(1500);
    if (!(await page.locator(".toc-panel").isVisible())) await page.locator(".toc-toggle").click();
    await page.getByRole("button", { name: `Listen from “${unmadeSection}”` }).click();
    await page.waitForTimeout(1500);
    const waitingRow = page.locator(".toc-row.hearing");
    check(
      "listening from a part not made yet shows it's being made: a spinner on the section, in the contents' head and on what's playing",
      unmadeSection !== null &&
        (await waitingRow.innerText()).includes(unmadeSection) &&
        (await waitingRow.locator(".toc-listen .spinner").count()) === 1 &&
        (await page.locator(".toc-head .toc-status").innerText()) === "Making this part…" &&
        (await page.locator(".mini-player-toggle .spinner").count()) === 1 &&
        (await page.locator(".mini-player-sub").innerText()).includes("Making this part…"),
      String(unmadeSection),
    );
    if (process.env.CHECK_SHOTS) await page.locator(".toc-panel").screenshot({ path: join(process.env.CHECK_SHOTS, "contents-waiting.png") });
    await page.locator(".mini-player-toggle").click();
    await page.waitForTimeout(300);
    check("paused, it shows Play again rather than that it's getting ready", (await page.locator(".mini-player-toggle").getAttribute("aria-label")) === "Play" && (await page.locator(".toc-head .toc-status").count()) === 0);
    await fetch(`${FAKE}/fake-audio-hold`, { method: "POST", body: JSON.stringify({ hold: false }) });
    await page.locator(".mini-player-toggle").click();
    await page.waitForTimeout(2500);
    check("once its part is made, it plays and the spinner goes", (await page.locator(".mini-player-toggle").getAttribute("aria-label")) === "Pause" && (await page.locator(".toc-listen .spinner").count()) === 0);
    await page.locator(".mini-player-toggle").click();
    await page.waitForTimeout(300);

    // Spec: AUD-14
    // A section recorded before the paper had one reading becomes part of it when the app starts.
    const nowScript = JSON.parse((await q(`SELECT script FROM recordings WHERE id = '${rec?.id}'`))[0]?.script ?? "{}");
    const introAt = (nowScript.chapters ?? []).findIndex((c) => c.key === "html:S1");
    const introSource = nowScript.chapters?.[introAt]?.chunks?.[0]?.source ?? "";
    const earlierScript = JSON.stringify({ chapters: [{ title: "1 Introduction", chunks: [{ source: introSource, passages: ["Old one.", "Old two."] }] }] }).replace(/'/g, "''");
    const earlierId = "recordings_01jd00000000000000000ear1y";
    await q(
      `INSERT INTO recordings (id, kind, title, items, section, voice, speech_model, status, progress, script, device, created_at, updated_at) VALUES ('${earlierId}', 'verbatim', 'Attention: 1 Introduction', '["${arx?.id}"]', 'html:S1', 'Charon', '${rec?.speech_model}', 'listening', 0.5, '${earlierScript}', 'dev_this', '2026-11-23T00:00:00Z', '2026-11-23T00:00:00Z')`,
    );
    for (const [n, text] of ["Old one.", "Old two."].entries()) {
      await q(
        `INSERT INTO recording_pieces (id, recording_id, chapter, chunk, passage, seconds, data, created_at, speech_key) SELECT '${earlierId}.0.0.${n}', '${earlierId}', 0, 0, ${n}, 3, data, 'x', '${rec?.speech_model}|Charon|${text}' FROM recording_pieces LIMIT 1`,
      );
    }
    await page.goto(`${APP}/audio`);
    await page.waitForTimeout(2500);
    const adopted = JSON.parse((await q(`SELECT script FROM recordings WHERE id = '${rec?.id}'`))[0]?.script ?? "{}");
    const adoptedPieces = (await q(`SELECT id FROM recording_pieces WHERE recording_id = '${rec?.id}' AND chapter = ${introAt} ORDER BY id`)).map((r) => r.id);
    check(
      "a section recorded before the paper had one reading becomes part of it: its text and what was spoken",
      (await q(`SELECT count(*) AS n FROM recordings WHERE id = '${earlierId}'`))[0].n === 0 && adopted.chapters?.[introAt]?.chunks?.[0]?.passages?.join("|") === "Old one.|Old two." && adoptedPieces.length === 2,
      JSON.stringify({ adoptedPieces, passages: adopted.chapters?.[introAt]?.chunks?.[0]?.passages }),
    );

    // Spec: AUD-15
    await page.goto(`${APP}/audio/${rec?.id}`);
    await page.waitForTimeout(1500);
    await page.getByRole("button", { name: "More for this recording" }).click();
    await page.getByRole("menuitem", { name: "Read in another voice…" }).click();
    await page.getByLabel("Voice", { exact: true }).selectOption("Kore");
    await page.getByRole("button", { name: "Read in Kore" }).click();
    await page.waitForTimeout(1800);
    const kore = (await q(`SELECT voice, script FROM recordings WHERE id = '${rec?.id}'`))[0];
    const koreKeys = (await q(`SELECT speech_key FROM recording_pieces WHERE recording_id = '${rec?.id}'`)).map((r) => r.speech_key);
    check(
      "read in another voice, it starts afresh: what was spoken goes, its text stays",
      kore?.voice === "Kore" && JSON.parse(kore?.script ?? "{}").chapters?.[attention]?.chunks?.[0]?.passages?.length === 4 && koreKeys.length > 0 && koreKeys.every((k) => k.includes("|Kore|")),
      JSON.stringify({ voice: kore?.voice, koreKeys }),
    );

    // Spec: AUD-2
    // A post's sections are its headings: each is its heading and what follows it, up to the next.
    await page.goto(`${APP}/library/${post?.id}`);
    await page.waitForTimeout(1200);
    await page.getByRole("button", { name: "More for this item" }).click();
    await page.getByRole("menuitem", { name: "Listen", exact: true }).click();
    await page.waitForTimeout(2500);
    await page.locator(".mini-player-toggle").click();
    const postReading = (await q(`SELECT id FROM recordings WHERE kind = 'verbatim' AND items = '["${post?.id}"]'`))[0]?.id;
    const ps = JSON.parse((await q(`SELECT script FROM recordings WHERE id = '${postReading}'`))[0]?.script ?? "{}");
    const src = (c) => (c?.chunks ?? []).map((k) => k.source).join(" ");
    check(
      "a post read aloud: its opening, then each heading with what follows it, up to the next",
      (ps.chapters ?? []).map((c) => c.title).join("|") === "On Compilers|Front ends|Back ends" &&
        src(ps.chapters[0]).includes("Why, paragraph 6") &&
        !src(ps.chapters[0]).includes("Parsing") &&
        src(ps.chapters[1]).includes("Parsing, paragraph 6") &&
        !src(ps.chapters[1]).includes("Emitting") &&
        src(ps.chapters[2]).includes("Emitting, paragraph 6"),
      JSON.stringify((ps.chapters ?? []).map((c) => [c.title, src(c).length])),
    );

    // Spec: AUD-17
    // A reading prepared before its text was read this way follows it again; what was made waits, kept aside.
    const stale = JSON.stringify({
      chapters: [
        { title: "On Compilers", key: "front", chunks: [{ source: "the whole post, as it was read before", passages: ps.chapters?.[0]?.chunks?.[0]?.passages }] },
        { title: "Front ends", key: ps.chapters?.[1]?.key, chunks: [{ source: "Front ends", passages: null }] },
      ],
    }).replace(/'/g, "''");
    const madeBefore = (await q(`SELECT count(*) AS n FROM recording_pieces WHERE recording_id = '${postReading}'`))[0].n;
    await q(`UPDATE recordings SET script = '${stale}' WHERE id = '${postReading}'`);
    await page.goto(`${APP}/audio`);
    await page.waitForTimeout(2500);
    const followed = JSON.parse((await q(`SELECT script FROM recordings WHERE id = '${postReading}'`))[0]?.script ?? "{}");
    const parked = (await q(`SELECT count(*) AS n FROM recording_pieces WHERE recording_id = '${postReading}' AND id LIKE '%.parked.%'`))[0].n;
    check(
      "a reading follows its item's text again, what was made of it kept aside to use again",
      (followed.chapters ?? []).map((c) => c.title).join("|") === "On Compilers|Front ends|Back ends" && src(followed.chapters?.[0]) === src(ps.chapters?.[0]) && madeBefore >= 2 && parked === madeBefore,
      JSON.stringify({ madeBefore, parked, titles: (followed.chapters ?? []).map((c) => c.title) }),
    );

    // A recording made before, at once, as one file, still plays.
    const oldId = "recordings_01old0000000000000000000000";
    await q(
      `INSERT INTO recordings (id, kind, title, items, voice, speech_model, status, progress, script, chapters, duration_seconds, device, created_at, updated_at) VALUES ('${oldId}', 'verbatim', 'Made before', '[]', 'Charon', 'm', 'ready', 1, '{"chapters":[{"title":"Old","paragraphs":["One."]}]}', '[{"title":"Old","start":0}]', 3, 'dev_this', '2020-01-01T00:00:00Z', '2020-01-01T00:00:00Z')`,
    );
    await q(`INSERT INTO recording_files (recording_id, media_type, data) SELECT '${oldId}', 'audio/webm', data FROM recording_pieces WHERE recording_id = '${rec?.id}' LIMIT 1`);
    await page.goto(`${APP}/audio/${oldId}`);
    await page.waitForTimeout(1500);
    await page.getByRole("button", { name: "Play" }).click();
    await page.waitForTimeout(1500);
    check("a recording made before as one file still plays", (await page.getByRole("button", { name: "Pause" }).count()) === 1 && (await page.locator(".player-times span").first().innerText()) !== "0:00");
    await page.getByRole("button", { name: "Pause" }).click();
    check("and isn't made again", (await q(`SELECT count(*) AS n FROM recording_pieces WHERE recording_id = '${oldId}'`))[0].n === 0);
    await page.goto(`${APP}/audio/${rec?.id}`);
    await page.waitForTimeout(1200);

    // Spec: AUD-1, APP-12
    await page.getByRole("link", { name: "← Audio" }).click();
    await page.waitForURL(/\/audio$/);
    await page.waitForTimeout(800);
    check("the audio library lists the reading, and offers no deleting", (await page.locator(".library-list").innerText()).includes("Reading · ") && (await page.locator(".library-list").innerText()).includes("Attention Is All You Need") && (await page.locator(".library-list button").count()) === 0);
    check("what's playing stays at hand on other screens", await page.locator(".mini-player").isVisible());
    // Spec: AUD-22
    const audioBar = page.locator(".library-row", { hasText: "Attention Is All You Need" }).filter({ hasText: "Reading · " }).first().locator(".made-bar");
    check(
      "each recording shows a bar of its chapters, each filled as far as it's made",
      (await audioBar.count()) === 1 &&
        (await audioBar.locator(".made-bar-part").count()) >= 3 &&
        (await audioBar.locator(".made-bar-part.made, .made-bar-fill").count()) >= 1 &&
        /^\d+% recorded$/.test((await audioBar.getAttribute("aria-label")) ?? ""),
      String(await audioBar.getAttribute("aria-label").catch(() => null)),
    );
    const audioLabel = await audioBar.getAttribute("aria-label").catch(() => null);
    if (process.env.CHECK_SHOTS) await page.screenshot({ path: join(process.env.CHECK_SHOTS, "audio-list.png") });
    await page.goto(APP + "/library");
    await page.waitForTimeout(1500);
    const attentionRow = page.locator(".library-row", { hasText: "Attention Is All You Need" }).first();
    check(
      "the library's list shows the same bar under an item with a reading",
      audioLabel !== null && (await attentionRow.locator(".made-bar").getAttribute("aria-label").catch(() => null)) === audioLabel,
      String(audioLabel),
    );
    check("and none under an item without one", (await page.locator(".library-row", { hasText: "Of Gears and Levers" }).locator(".made-bar").count()) === 0);
    // Spec: LIB-41
    const teaser = await attentionRow.locator(".library-teaser").innerText().catch(() => "");
    check("an item shows a line of its text, its abstract, and not its authors", teaser.startsWith("The dominant sequence transduction models") && !(await attentionRow.innerText()).includes("Vaswani"), teaser);
    check(
      "cut off where the line ends",
      await attentionRow.locator(".library-teaser").evaluate((e) => getComputedStyle(e).whiteSpace === "nowrap" && getComputedStyle(e).textOverflow === "ellipsis" && e.scrollHeight <= e.clientHeight + 1),
    );
    const pdfTeaser = await page.locator(".library-row", { hasText: "On Computable Numbers, with an Application" }).first().locator(".library-teaser").innerText().catch(() => "");
    check("a PDF's line comes from its text", pdfTeaser.length > 20, pdfTeaser);
    const threadTeaser = await page.locator(".library-row", { hasText: "Show HN: Loops all the way" }).first().locator(".library-teaser").innerText().catch(() => "");
    check("a thread's line is its story's text, else its first comment, its paragraphs apart", threadTeaser.startsWith("Loved it. A second thought"), threadTeaser);
    if (process.env.CHECK_SHOTS) {
      await attentionRow.scrollIntoViewIfNeeded();
      await page.screenshot({ path: join(process.env.CHECK_SHOTS, "library-list.png") });
    }
    await page.goto(APP + "/audio");
    await page.waitForTimeout(800);

    // Spec: AUD-4
    await fetch(`${FAKE}/fake-model`, {
      method: "POST",
      body: JSON.stringify({
        answer: {
          title: "Two papers on machines",
          parts: [
            { title: "The question", paragraphs: ["What can machines compute?", "Turing's answer.", "Church's answer."] },
            { title: "The answer", paragraphs: ["Less than everything.", "Some things can't be decided."] },
          ],
        },
      }),
    });
    await page.getByRole("button", { name: "Summarize papers…" }).click();
    await page.locator(".summarize-items label").nth(0).click();
    await page.locator(".summarize-items label").nth(1).click();
    await page.getByRole("radio", { name: "5 min", exact: true }).click();
    await page.getByRole("button", { name: "Create AI summary" }).click();
    await page.waitForURL(/\/audio\/recording_/, { timeout: 10000 });
    await page.waitForTimeout(2000);
    const sum = (await q("SELECT id, title, kind, minutes, items, script, status, provenance FROM recordings WHERE kind = 'summary'"))[0];
    // Spec: AUD-16
    const prov = JSON.parse(sum?.provenance ?? "{}");
    check(
      "a summary keeps its script and where it came from: its works and which texts, the model and what it was told, its length and voice",
      prov.sources?.length === 2 && prov.sources.every((s) => (s.text === "html" || s.text === "pdf") && s.characters > 0) && prov.scriptModel && prov.instructions?.includes("About 750 words") && prov.minutes === 5 && prov.voice && prov.speechModel && prov.made,
      sum?.provenance?.slice(0, 300),
    );
    await page.locator(".recording-provenance > summary").click();
    check("and shows it", (await page.locator(".recording-provenance").innerText()).includes("Written by") && (await page.locator(".recording-provenance").innerText()).includes("characters read"));
    check("several papers are summarized aloud, one narrator, at the length chosen", sum?.title === "Two papers on machines" && sum?.minutes === 5 && JSON.parse(sum?.items ?? "[]").length === 2, JSON.stringify({ ...sum, script: undefined }));
    check("the summary's parts are its chapters", (await page.locator(".recording-chapters").innerText()).includes("The question") && JSON.parse(sum?.script ?? "{}").chapters?.length === 2);
    // Spec: AUD-13
    const sumMade = (await q(`SELECT count(*) AS n FROM recording_pieces WHERE recording_id = '${sum?.id}'`))[0].n;
    await page.getByRole("button", { name: "More for this recording" }).click();
    await page.getByRole("menuitem", { name: "Make it all now" }).click();
    await page.waitForTimeout(1500);
    const sumAll = (await q(`SELECT status, (SELECT count(*) FROM recording_pieces WHERE recording_id = r.id) AS n FROM recordings r WHERE id = '${sum?.id}'`))[0];
    check("the rest of a recording can be made at once", sumMade === 2 && sumAll?.n === 5 && sumAll?.status === "ready", JSON.stringify({ sumMade, ...sumAll }));
    const sumAsk = JSON.stringify((await (await fetch(`${FAKE}/fake-requests`)).json()).slice(-1));
    check("asked for the words five minutes take", sumAsk.includes("About 750 words"));
    // Spec: AUD-4
    const writers = (await q(`SELECT p.name FROM authorships s JOIN people p ON p.id = s.person_id WHERE s.item_id IN (${JSON.parse(sum?.items ?? "[]").map((i) => `'${i}'`).join(",")})`)).map((r) => r.name);
    check("and told nothing of who wrote them", writers.length > 0 && writers.every((n) => !sumAsk.includes(n)), JSON.stringify(writers));

    // Spec: APP-12
    await page.getByRole("button", { name: "More for this recording" }).click();
    await page.getByRole("menuitem", { name: "Delete recording" }).click();
    await page.getByRole("menuitem", { name: "Really delete this recording?" }).click();
    await page.waitForURL(/\/audio$/);
    check("a recording is deleted from its own menu", (await q("SELECT count(*) AS n FROM recordings WHERE kind = 'summary'"))[0].n === 0);

    // Spec: WORK-1
    const work = await (await fetch(`${FAKE}/fake-work`)).json();
    check(
      "an answer, a recording's script and an item's details run as work, each begun and ended",
      ["Answering “", "Writing the script for “", "Reading the details of “", "from arXiv"].every(
        (w) => work.log.some((e) => e.event === "begin" && e.title.includes(w)) && work.log.some((e) => e.event === "end" && e.title.includes(w)),
      ),
      JSON.stringify(work.log.slice(-6)),
    );
    check("and nothing is left running once it's all done", work.running.length === 0, JSON.stringify(work.running));

    // Spec: DIAG-1, DIAG-2, DIAG-3
    await page.setViewportSize({ width: 1200, height: 800 });
    await page.evaluate(() => setTimeout(() => {
      throw new Error("A failure nothing caught, from the checks");
    }));
    await page.waitForTimeout(800);
    for (let i = errors.length - 1; i >= 0; i--) if (errors[i].includes("from the checks")) errors.splice(i, 1);
    await page.goto(APP + "/settings");
    await page.waitForTimeout(1000);
    const diagRow = await page.locator(".settings-row", { hasText: "Diagnostics" }).innerText();
    check("Settings has a Diagnostics row saying what failed in the last day", /\d+ failures? in the last day/.test(diagRow), diagRow);
    await page.locator(".settings-row", { hasText: "Diagnostics" }).click();
    await page.waitForURL(/\/settings\/diagnostics$/);
    await page.waitForTimeout(1000);
    const log = await page.locator(".diag-log").innerText();
    check("the log has the failed answer with what the model said", log.includes("Failed: Answering") && log.includes("bad day"), log.slice(0, 400));
    check("and what nothing caught", log.includes("A failure nothing caught, from the checks"));
    check("and the work done, and the screens opened", log.includes("Finished: Writing the script for") && log.includes("Opened /library"));
    await page.getByRole("radio", { name: "Failures" }).click();
    await page.waitForTimeout(600);
    const failuresOnly = await page.locator(".diag-log").innerText();
    check("failures alone, when chosen, with the address saying so", page.url().endsWith("?show=failures") && failuresOnly.includes("Failed: Answering") && !failuresOnly.includes("Opened /"), page.url());
    check(
      "the log is plain text, an entry a line with its details under it, as copied",
      /\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{3} [+-]\d\d:\d\d  ERROR {4}assistant  Failed: Answering[^\n]*\n {4}on \/chats\/chat_/.test(failuresOnly),
      failuresOnly.slice(0, 300),
    );
    if (process.env.CHECK_SHOTS) {
      await page.setViewportSize({ width: 390, height: 800 });
      await page.goto(APP + "/settings/diagnostics");
      await page.waitForTimeout(1200);
      await page.screenshot({ path: join(process.env.CHECK_SHOTS, "diagnostics-phone.png") });
      await page.setViewportSize({ width: 1200, height: 800 });
      await page.goto(APP + "/settings/diagnostics?show=failures");
      await page.waitForTimeout(1000);
    }

    // Spec: DIAG-4, DIAG-5
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: APP });
    await page.getByRole("button", { name: "Copy everything" }).click();
    await page.waitForTimeout(1500);
    const copied = await page.evaluate(() => navigator.clipboard.readText());
    check(
      "one press copies everything for a coding agent: the app, how it's set up, and the log oldest first",
      copied.startsWith("# Commonplace diagnostics") &&
        copied.includes("- Version: 0.1.0 (development build, com.madsbuch.commonplace.dev") &&
        copied.includes("- Models: assistant ") &&
        copied.includes("## Running now") &&
        copied.indexOf("Opened /") < copied.indexOf("Failed: Answering") &&
        /\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{3} [+-]\d\d:\d\d  ERROR {4}assistant  Failed: Answering/.test(copied),
      copied.slice(0, 600),
    );
    check("and never the key", !copied.includes("sk-test") && copied.includes("an OpenRouter key is set"));
    check("the page says it's copied", (await page.locator(".diag-actions [role=status]").innerText()).startsWith("Copied, with "));

    // Spec: DIAG-6
    await page.getByRole("button", { name: "More for the diagnostics" }).click();
    await page.getByRole("menuitem", { name: "Empty the log" }).click();
    await page.getByRole("menuitem", { name: "Really empty it?" }).click();
    await page.waitForTimeout(800);
    check("the log is emptied from its menu, asking first", (await q("SELECT count(*) AS n FROM diagnostics WHERE level = 'error'"))[0].n === 0);

    // Spec: BLK-7, HEAD-2
    await page.setViewportSize({ width: 1200, height: 900 });
    await page.goto(APP);
    await page.getByRole("button", { name: "New page" }).first().click();
    await page.waitForURL(/\/page\//);
    await page.locator(".page-title").fill("Test page");
    await page.keyboard.press("Enter");
    await page.locator(".bn-editor").click();
    for (const line of ["# Here is a H1", "## Here is a H2", "### Here is a H3", "Hmm, what to do", "When I want a bit of room between my paragraphs?", "- But I don't want anything on", "lists"]) {
      await page.keyboard.type(line);
      await page.keyboard.press("Enter");
    }
    await page.keyboard.press("Tab");
    await page.keyboard.type("or sublists");
    await page.waitForTimeout(800);
    const spacing = await page.evaluate(() => {
      const size = (el) => (el ? parseFloat(getComputedStyle(el).fontSize) : 0);
      const blocks = [...document.querySelectorAll(".bn-editor .bn-block-content")];
      const byText = (t) => blocks.find((b) => (b.textContent ?? "").trim() === t);
      const gap = (a, b) => (a && b ? Math.round(b.getBoundingClientRect().top - a.getBoundingClientRect().bottom) : -1);
      const p1 = byText("Hmm, what to do");
      const p2 = byText("When I want a bit of room between my paragraphs?");
      const i1 = byText("But I don't want anything on");
      const i2 = byText("lists");
      const i3 = byText("or sublists");
      return {
        sizes: [size(document.querySelector(".page-title")), size(byText("Here is a H1")), size(byText("Here is a H2")), size(byText("Here is a H3")), size(p1)],
        paragraphs: gap(p1, p2),
        beforeList: gap(p2, i1),
        items: gap(i1, i2),
        sublist: gap(i2, i3),
      };
    });
    const [titleSize, h1Size, h2Size, h3Size, textSize] = spacing.sizes;
    check("the page's title is the largest text; headings get smaller by level, all above the text", titleSize > h1Size && h1Size > h2Size && h2Size > h3Size && h3Size > textSize, JSON.stringify(spacing.sizes));
    check("paragraphs stand apart; a list stands apart as a whole; its items and sublists stand together", spacing.paragraphs >= spacing.items + 8 && spacing.beforeList === spacing.paragraphs && spacing.sublist === spacing.items, JSON.stringify(spacing));
    if (process.env.CHECK_SHOTS) await page.screenshot({ path: join(process.env.CHECK_SHOTS, "spacing.png") });

    // Spec: QUOTE-1, QUOTE-2, QUOTE-3
    await page.goto(APP);
    await page.getByRole("button", { name: "New page" }).first().click();
    await page.waitForURL(/\/page\//);
    const quotePageUrl = page.url();
    await page.locator(".page-title").fill("Quotes");
    await page.keyboard.press("Enter");
    await page.locator(".bn-editor").click();
    await page.keyboard.type("> A proposition is the type of its proofs, $P : \\mathrm{Prop}$.");
    await page.waitForTimeout(1200);
    const quoteRows = await q("SELECT id, type, props, content FROM blocks WHERE deleted_at IS NULL AND type = 'quote'");
    check(
      "typing `> ` makes a quote block with its inline text and maths, and no empty attribution prop",
      quoteRows.length === 1 && quoteRows[0].props === "{}" && quoteRows[0].content.includes('"type":"math"'),
      JSON.stringify(quoteRows),
    );
    await page.reload();
    await page.waitForTimeout(1000);
    check(
      "a quote survives reload with typeset maths and no attribution shown when empty",
      (await page.locator(".quote-block blockquote.quote-body").innerText()).includes("A proposition is the type of its proofs") &&
        (await page.locator(".quote-block .math-inline .katex").count()) === 1 &&
        (await page.locator(".quote-attribution").count()) === 0,
    );
    await page.goto(quotePageUrl + "/history");
    await page.waitForTimeout(1000);
    check(
      "an empty attribution shows nothing in read-only history view",
      (await page.locator(".history-page .quote-block").count()) === 1 &&
        (await page.locator(".history-page .quote-add-attr").count()) === 0 &&
        (await page.locator(".history-page .quote-attribution").count()) === 0,
    );
    await page.goto(quotePageUrl);
    await page.waitForTimeout(1000);
    await page.locator(".quote-block").hover();
    await page.locator(".quote-add-attr").click();
    await page.locator(".quote-attr-input").waitFor({ timeout: 3000 });
    await page.keyboard.type("Vaswani et al., @Attention");
    // A page made above ("Notes on Attention Is All You Need") matches too; choose the paper.
    const linkOption = (title) => page.locator(".quote-link-menu .quote-link-option", { has: page.locator(".quote-link-title", { hasText: new RegExp(`^${title}$`) }) });
    await linkOption("Attention Is All You Need").click({ timeout: 4000 });
    await page.keyboard.type(" and @Simple");
    await linkOption("Simple types").click({ timeout: 4000 });
    await page.keyboard.press("Enter");
    await page.waitForTimeout(1200);
    const attrRow = (await q("SELECT id, props FROM blocks WHERE deleted_at IS NULL AND type = 'quote'"))[0];
    const attrProps = JSON.parse(attrRow?.props ?? "{}");
    check(
      "a quote attribution stores free text alongside inline library and page links",
      Array.isArray(attrProps.attribution) &&
        attrProps.attribution.some((r) => r.type === "text" && r.text.includes("Vaswani")) &&
        attrProps.attribution.some((r) => r.type === "libraryLink") &&
        attrProps.attribution.some((r) => r.type === "pageLink"),
      attrRow?.props,
    );
    await page.reload();
    await page.waitForTimeout(1000);
    const attrText = await page.locator(".quote-attribution").innerText();
    check(
      "the quote attribution survives reload with live link titles",
      attrText.includes("Vaswani et al.,") && attrText.includes("Attention Is All You Need") && attrText.includes("Simple types"),
      attrText,
    );
    if (process.env.CHECK_SHOTS) await page.screenshot({ path: join(process.env.CHECK_SHOTS, "quotes.png") });
    await page.locator(".quote-attribution .library-link").click();
    await page.waitForURL(/\/library\//);
    await openDetails();
    await page.locator(".item-linked-from", { hasText: "Quotes" }).waitFor({ timeout: 5000 }).catch(() => undefined);
    check(
      "a library link in a quote's attribution opens the item and counts as linking from the page",
      (await page.locator(".item-linked-from").innerText().catch(() => "")).includes("Quotes"),
      await page.locator(".item-linked-from").innerText().catch(() => ""),
    );
    await page.locator(".item-linked-from a", { hasText: "Quotes" }).click();
    await page.waitForURL(new RegExp(`#${attrRow?.id}$`));
    check("following that link back lands on the quote block", page.url().endsWith(`#${attrRow?.id}`), page.url());

    // Spec: STAND-1, STAND-2, STAND-3
    await page.locator(".quote-block blockquote.quote-body").click();
    await page.keyboard.press("End");
    await page.keyboard.press("Enter");
    await page.keyboard.type("/standout");
    await page.waitForTimeout(400);
    await page.keyboard.press("Enter");
    await page.keyboard.type("Key takeaway: $A \\to B$ works constructively.");
    await page.waitForTimeout(1200);
    const standoutRows = await q("SELECT id, type, props, content FROM blocks WHERE deleted_at IS NULL AND type = 'standout'");
    check(
      "inserting /standout creates a standout block defaulting to the note tone with inline maths",
      standoutRows.length === 1 && JSON.parse(standoutRows[0].props).tone === "note" && standoutRows[0].content.includes('"type":"math"'),
      JSON.stringify(standoutRows),
    );
    await page.locator(".standout-tone-button").click();
    await page.locator(".standout-tone-option", { hasText: "Insight" }).click();
    await page.waitForTimeout(1200);
    const updatedStandout = (await q("SELECT props FROM blocks WHERE deleted_at IS NULL AND type = 'standout'"))[0];
    check("switching a standout's tone persists in its props", JSON.parse(updatedStandout?.props ?? "{}").tone === "insight", updatedStandout?.props);
    await page.reload();
    await page.waitForTimeout(1000);
    check(
      "a standout block survives reload with its chosen tone and typeset maths",
      (await page.locator(".standout-block.standout-insight").count()) === 1 &&
        (await page.locator(".standout-block .math-inline .katex").count()) === 1,
    );
    await page.goto(quotePageUrl + "/history");
    await page.waitForTimeout(1000);
    check(
      "in read-only history view a standout shows its icon without a tone switcher button",
      (await page.locator(".history-page .standout-block").count()) === 1 &&
        (await page.locator(".history-page .standout-tone-button").count()) === 0,
    );

    // Spec: MATH-1, MATH-2, MATH-3
    await page.goto(quotePageUrl);
    await page.waitForTimeout(1000);
    await caretAtEnd(page.locator(".standout-block .standout-body"), "right");
    await page.keyboard.press("Enter");
    await page.keyboard.type("$$ ");
    await page.locator(".math-block-input").waitFor({ timeout: 3000 });
    // It takes the focus a moment after it opens (past the space that opened it).
    await page.waitForFunction(() => document.activeElement?.classList.contains("math-block-input"), null, { timeout: 3000 }).catch(() => undefined);
    await page.keyboard.type("P(A \\mid B) = \\frac{P(B \\mid A) P(A)}{P(B)}");
    check(
      "typing `$$ ` opens a display maths editor with a live KaTeX preview",
      (await page.locator(".math-block-preview .katex-display").count()) === 1,
    );
    await page.locator(".math-block-done").click();
    await page.waitForTimeout(1200);
    const mathRows = await q("SELECT type, props, content FROM blocks WHERE deleted_at IS NULL AND type = 'math'");
    check(
      "a display maths block stores its LaTeX source as type `math`",
      mathRows.length === 1 && mathRows[0].props === "{}" && JSON.parse(mathRows[0].content).includes("\\frac{P(B \\mid A) P(A)}{P(B)}"),
      JSON.stringify(mathRows),
    );
    await page.reload();
    await page.waitForTimeout(1000);
    check(
      "display maths survives reload as a centered equation with no editor chrome",
      (await page.locator(".math-block-view .katex-display").count()) === 1 &&
        (await page.locator(".math-block-input").count()) === 0,
    );

    // Spec: CHK-1, CHK-2, CHK-3
    await caretAtEnd(page.locator(".standout-block .standout-body"), "right");
    await page.keyboard.press("Enter");
    await page.keyboard.type("[] Check the proof");
    await page.keyboard.press("Enter");
    await page.keyboard.type("Write summary");
    await page.keyboard.press("Enter");
    await page.keyboard.press("Enter");
    await page.keyboard.type("[x]Already done");
    await page.waitForTimeout(1200);
    const checklistRows = await q(
      "SELECT id, type, props, content FROM blocks WHERE deleted_at IS NULL AND type = 'checklist' ORDER BY position",
    );
    check(
      "typing [] and [x] creates checklist items immediately, ignores a trailing space, and continues on Enter",
      checklistRows.length === 3 &&
        JSON.parse(checklistRows[0].props).checked === false &&
        JSON.parse(checklistRows[0].content)[0]?.text === "Check the proof" &&
        JSON.parse(checklistRows[1].props).checked === false &&
        JSON.parse(checklistRows[1].content)[0]?.text === "Write summary" &&
        JSON.parse(checklistRows[2].props).checked === true &&
        JSON.parse(checklistRows[2].content)[0]?.text === "Already done",
      JSON.stringify(checklistRows),
    );
    await page.locator(".checklist-box").first().click();
    await page.waitForTimeout(1200);
    const toggledRow = (await q(`SELECT props FROM blocks WHERE id = '${checklistRows[0]?.id}'`))[0];
    check(
      "clicking a checklist checkbox toggles its checked state and persists it",
      JSON.parse(toggledRow?.props ?? "{}").checked === true &&
        (await page.locator(".checklist-block.is-checked").count()) === 2,
      toggledRow?.props,
    );
    await page.reload();
    await page.waitForTimeout(1000);
    check(
      "checklist items survive reload with their checked state",
      (await page.locator(".checklist-block").count()) === 3 &&
        (await page.locator(".checklist-block.is-checked").count()) === 2,
    );
    await page.locator(".checklist-box").first().click();
    await page.waitForTimeout(1200);
    check(
      "clicking a checked box unchecks it again",
      (await page.locator(".checklist-block.is-checked").count()) === 1,
    );
    await page.goto(quotePageUrl + "/history");
    await page.waitForTimeout(1000);
    check(
      "in read-only history view checklist checkboxes are shown disabled",
      (await page.locator(".history-page .checklist-box:disabled").count()) === 3,
    );

    // Spec: CHK-2
    // Android's keyboards send no Enter key press: the web view splits the
    // line itself (ProseMirror leaves a Chrome-on-Android Enter keydown be).
    {
      const android = await browser.newContext({
        viewport: { width: 400, height: 800 },
        userAgent: "Mozilla/5.0 (Linux; Android 14; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36",
      });
      const phone = await android.newPage();
      await phone.addInitScript({ path: join(__dirname, "fake-tauri-init.js") });
      await phone.goto(quotePageUrl);
      const last = phone.locator(".checklist-block .checklist-body").last();
      await last.waitFor();
      await last.click();
      await phone.waitForTimeout(200);
      await phone.keyboard.press("End");
      await phone.keyboard.press("Enter");
      await phone.keyboard.type("Typed on a phone");
      await phone.waitForTimeout(1200);
      const rows = await q("SELECT props, content FROM blocks WHERE deleted_at IS NULL AND type = 'checklist' ORDER BY position");
      check(
        "Enter from a phone's keyboard in a checklist item starts another unchecked item",
        rows.length === 4 &&
          JSON.parse(rows[3].props).checked === false &&
          JSON.parse(rows[3].content)[0]?.text === "Typed on a phone" &&
          JSON.parse(rows[2].content)[0]?.text === "Already done",
        JSON.stringify(rows),
      );
      await android.close();
    }

    // Spec: HOME-1, HOME-2, HOME-3, HOME-4, HOME-5, HOME-6, HOME-7, HOME-8
    await page.setViewportSize({ width: 1200, height: 900 });
    await page.goto(quotePageUrl);
    await page.locator(".page-title").waitFor();
    await page.goto(APP);
    await page.locator(".home-screen").waitFor({ timeout: 5000 });
    await page.waitForTimeout(800);
    check("the app opens on the start page, not the page last open", new URL(page.url()).pathname === "/" && (await page.locator(".home-screen h1").innerText()) === "Commonplace");
    check("the sidebar names it Home", (await page.locator(".nav-main a.active").innerText()).trim() === "Home");
    check("it offers the page last open", (await page.locator(".home-tile-accent .home-tile-title").innerText()) === "Quotes");
    const days = await q("SELECT count(*) AS n FROM (SELECT DISTINCT date(created_at, 'localtime'), block_id FROM revisions)");
    const shownTotal = Number((await page.locator(".home-count b").innerText()).replace(/,/g, ""));
    check("it counts every block touched, once a day", shownTotal > 0 && shownTotal === days[0].n, `${shownTotal} vs ${days[0].n}`);
    check("the grid is a year of weeks with today marked and shaded", (await page.locator(".home-grid .home-day.today").count()) === 1 && (await page.locator('.home-grid .home-day.today[data-level="0"]').count()) === 0);
    await page.locator(".home-grid .home-day.today").hover();
    check("pointing at a day says its date and count", /contribution/.test(await page.locator(".home-tip").innerText()));
    check("no more than three recordings to carry on with", (await page.locator(".home-listen").count()) <= 3);
    check("with nothing pinned it says so", (await page.locator(".home-section", { hasText: "Pinned" }).innerText()).includes("No pages pinned yet"));

    for (const target of [quotePageUrl, url]) {
      await page.goto(target);
      await page.locator(".page-title").waitFor();
      await page.getByRole("button", { name: "More for this page" }).click();
      await page.getByRole("menuitem", { name: "Pin to start page" }).click();
      await page.waitForTimeout(400);
    }
    await page.getByRole("menuitem").first().waitFor({ state: "detached" }).catch(() => undefined);
    await page.getByRole("button", { name: "More for this page" }).click();
    const unpinItem = await page.getByRole("menuitem", { name: "Unpin from start page" }).waitFor({ timeout: 3000 }).then(() => true, () => false);
    check("a pinned page's menu offers to unpin it", unpinItem, (await page.getByRole("menuitem").allInnerTexts()).join("|"));
    await page.keyboard.press("Escape");
    const pinRows = await q("SELECT id, page_id FROM pins ORDER BY position");
    check("pins are rows of their own, ids derived from their pages", pinRows.length === 2 && pinRows.every((r) => r.id.startsWith("pin_")));
    await page.goto(APP);
    await page.locator(".home-pin").first().waitFor({ timeout: 5000 });
    const pinTitles = async () => page.locator(".home-pin .home-tile-title").allInnerTexts();
    check("the start page lists the pinned pages in the order they were pinned", (await pinTitles()).join("|") === "Quotes|Simple types", (await pinTitles()).join("|"));
    const grip = await page.locator(".home-pin-grip").nth(1).boundingBox();
    const firstPin = await page.locator(".home-pin").first().boundingBox();
    if (grip && firstPin) {
      await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
      await page.mouse.down();
      await page.mouse.move(firstPin.x + firstPin.width / 2, firstPin.y + firstPin.height / 2, { steps: 8 });
      await page.mouse.up();
    }
    await page.waitForTimeout(800);
    const afterDrag = await q("SELECT p.page_id FROM pins p ORDER BY p.position");
    check("dragging a pin by its handle reorders it, and the order is stored", (await pinTitles()).join("|") === "Simple types|Quotes" && afterDrag[0]?.page_id === pinRows[1]?.page_id, (await pinTitles()).join("|"));
    if (process.env.CHECK_SHOTS) await page.screenshot({ path: join(process.env.CHECK_SHOTS, "home.png") });
    await page.locator(".home-pin .home-tile", { hasText: "Quotes" }).click();
    await page.waitForURL(/\/page\//);
    await page.getByRole("button", { name: "More for this page" }).click();
    await page.getByRole("menuitem", { name: "Unpin from start page" }).click();
    await page.waitForTimeout(400);
    check("unpinning takes the pin away", (await q("SELECT count(*) AS n FROM pins"))[0].n === 1);

    // Spec: APP-20
    await page.setViewportSize({ width: 1200, height: 800 });
    await page.goto(APP + "/library");
    await page.locator(".sidebar").waitFor();
    const widths = () =>
      page.evaluate(() => ({
        main: Math.round(document.querySelector(".main")?.getBoundingClientRect().width ?? 0),
        sidebarRight: Math.round(document.querySelector(".sidebar")?.getBoundingClientRect().right ?? 0),
      }));
    await page.getByRole("button", { name: "Put the sidebar away" }).click();
    await page.waitForTimeout(400);
    const putAway = await widths();
    check("the sidebar can be put away, giving the screen the whole width", putAway.main === 1200 && putAway.sidebarRight <= 0 && (await page.locator(".sidebar-toggle").isVisible()), JSON.stringify(putAway));
    await page.reload();
    await page.locator(".sidebar-toggle").waitFor({ timeout: 5000 });
    check("and stays away on this device", (await widths()).main === 1200);
    await page.locator(".sidebar-toggle").click();
    await page.waitForTimeout(400);
    check("put away, it opens over the screen", (await widths()).sidebarRight > 200 && (await widths()).main === 1200);
    await page.getByRole("button", { name: "Keep the sidebar beside the screen" }).click();
    await page.waitForTimeout(400);
    const pinnedAgain = await widths();
    check("and comes back beside it", pinnedAgain.main === 1200 - 264 && !(await page.locator(".sidebar-toggle").isVisible()), JSON.stringify(pinnedAgain));

    // Spec: APP-19
    // An Onyx Boox Max Lumi 2, upright: e-ink when following the system.
    await page.setViewportSize({ width: 825, height: 1100 });
    await fetch(`${FAKE}/fake-eink`, { method: "POST", body: JSON.stringify({ eink: true }) });
    await page.goto(APP + "/library");
    await page.waitForTimeout(1500);
    check("on an e-ink device, following the system means the e-ink theme", (await page.evaluate(() => document.documentElement.getAttribute("data-theme"))) === "eink");
    check(
      "and the choice is kept, so the next start paints it first",
      (await page.evaluate(() => localStorage.getItem("commonplace.eink-device"))) === "1",
    );
    // Spec: APP-17
    const einkLook = await page.evaluate(() => {
      const probe = document.createElement("span");
      probe.className = "spinner";
      document.body.appendChild(probe);
      const spin = getComputedStyle(probe).animationName;
      probe.remove();
      return { bg: getComputedStyle(document.body).backgroundColor, fg: getComputedStyle(document.body).color, spin };
    });
    check("it's black on white, and nothing in it moves", einkLook.bg === "rgb(255, 255, 255)" && einkLook.fg === "rgb(0, 0, 0)" && einkLook.spin === "none", JSON.stringify(einkLook));
    // Spec: APP-18
    const einkBar = page.locator(".library-row", { hasText: "Attention Is All You Need" }).first().locator(".made-bar-part").first();
    check("what's not yet recorded is outlined", (await einkBar.evaluate((e) => getComputedStyle(e).boxShadow).catch(() => "")).includes("inset"));
    if (process.env.CHECK_SHOTS) await page.screenshot({ path: join(process.env.CHECK_SHOTS, "eink-library.png") });

    // Spec: LIB-42, LIB-43
    const turing = (await q("SELECT i.id FROM library_items i JOIN library_files f ON f.item_id = i.id WHERE i.title LIKE 'On Computable Numbers, with an Application%'"))[0];
    await page.goto(`${APP}/library/${turing?.id}?view=pdf`);
    await page.waitForTimeout(2500);
    const pdfAt = () =>
      page.locator(".pdf-pages").evaluate((s) => {
        const first = s.querySelector(".pdf-page");
        return { top: s.scrollTop, view: s.clientHeight, page: first ? first.getBoundingClientRect().height : 0, overflow: getComputedStyle(s).overflowY, hash: location.hash };
      });
    const pdfStart = await pdfAt();
    const nextShows = await page.locator(".pdf-pages").evaluate((s) => {
      const second = s.querySelectorAll(".pdf-page")[1];
      return second ? second.getBoundingClientRect().top < s.getBoundingClientRect().bottom : false;
    });
    check(
      "a PDF fits its whole page to the view, a page to a screen, and doesn't scroll by itself",
      pdfStart.overflow === "hidden" && pdfStart.page > 300 && pdfStart.page <= pdfStart.view && !nextShows,
      JSON.stringify({ pdfStart, nextShows }),
    );
    const pdfBox = await page.locator(".pdf-pages").boundingBox();
    const tapAt = async (box, fx) => {
      if (!box) return;
      await page.mouse.click(box.x + box.width * fx, box.y + box.height / 2);
      await page.waitForTimeout(700);
    };
    await tapAt(pdfBox, 0.9);
    const pdfNext = await pdfAt();
    check("a tap on the right third turns to the next page", pdfNext.top > pdfStart.view - 40 && pdfNext.top < pdfStart.view + 40 && pdfNext.hash === "#page=2", JSON.stringify(pdfNext));
    await tapAt(pdfBox, 0.5);
    check("a tap in the middle doesn't turn", (await pdfAt()).top === pdfNext.top);
    await tapAt(pdfBox, 0.1);
    check("a tap on the left third turns back", (await pdfAt()).top === 0);
    if (process.env.CHECK_SHOTS) await page.screenshot({ path: join(process.env.CHECK_SHOTS, "eink-pdf.png") });

    // Spec: LIB-44
    // An Onyx Boox Palma: an e-ink phone, tapped with a finger.
    {
      const palma = await browser.newContext({ viewport: { width: 412, height: 824 }, hasTouch: true });
      const boox = await palma.newPage();
      await boox.addInitScript({ path: join(__dirname, "fake-tauri-init.js") });
      await boox.goto(`${APP}/library/${turing?.id}?view=pdf`);
      await boox.waitForTimeout(2500);
      const box = await boox.locator(".pdf-pages").boundingBox();
      const tap = async (fx) => {
        if (!box) return;
        await boox.touchscreen.tap(box.x + box.width * fx, box.y + box.height / 2);
        await boox.waitForTimeout(700);
      };
      /** Whether what's around is aside, and where the page in view starts, from the top of the view. */
      const state = () =>
        boox.locator(".pdf-pages").evaluate((s) => {
          const r = s.getBoundingClientRect();
          const pages = [...s.querySelectorAll(".pdf-page")];
          const inView = pages.find((p) => p.getBoundingClientRect().bottom > r.top + 1);
          return {
            aside: document.documentElement.classList.contains("pdf-reading"),
            page: Number(inView?.getAttribute("data-page")),
            offset: Math.round((inView?.getBoundingClientRect().top ?? 0) - r.top),
            nextTop: Math.round((pages[pages.indexOf(inView) + 1]?.getBoundingClientRect().top ?? 0) - r.top),
            view: Math.round(r.height),
            fits: !!inView && inView.getBoundingClientRect().left >= r.left && inView.getBoundingClientRect().right <= r.right,
          };
        });
      const start = await state();
      await tap(0.9);
      const turned = await state();
      check(
        "on an e-ink phone, turning forward gives the PDF the whole screen, the page whole at its top",
        !start.aside && turned.aside && turned.page === 2 && turned.offset === 12 && turned.fits && turned.view > start.view && turned.nextTop >= turned.view,
        JSON.stringify({ start, turned }),
      );
      await tap(0.1);
      const back = await state();
      check("turning back leaves the screen to the PDF", back.aside && back.page === 1 && back.offset === 12, JSON.stringify(back));
      await tap(0.9);
      await tap(0.5);
      const shown = await state();
      check(
        "a tap in the middle brings what's around back, the page still whole at the top",
        !shown.aside && shown.page === 2 && shown.offset === 12 && shown.fits && shown.nextTop >= shown.view,
        JSON.stringify(shown),
      );
      if (process.env.CHECK_SHOTS) await boox.screenshot({ path: join(process.env.CHECK_SHOTS, "eink-pdf-phone.png") });
      await palma.close();
    }

    await page.goto(`${APP}/library/${arx?.id}?view=text`);
    await page.waitForTimeout(2000);
    const textAt = () => page.locator(".html-pages").evaluate((s) => ({ top: s.scrollTop, view: s.clientHeight, overflow: getComputedStyle(s).overflowY }));
    const textStart = await textAt();
    const textBox = await page.locator(".html-pages").boundingBox();
    await tapAt(textBox ? { ...textBox, x: textBox.x, width: textBox.width } : null, 0.995);
    const textNext = await textAt();
    check(
      "a text turns a screenful, keeping two lines of the one before",
      textStart.overflow === "hidden" && textStart.top === 0 && textNext.top > textStart.view - 80 && textNext.top < textStart.view - 30,
      JSON.stringify({ textStart, textNext }),
    );
    if (process.env.CHECK_SHOTS) await page.screenshot({ path: join(process.env.CHECK_SHOTS, "eink-text.png") });
    await tapAt(textBox, 0.005);
    check("and back", (await textAt()).top === 0);

    // Spec: APP-4, APP-19
    await page.goto(APP + "/settings");
    await page.waitForTimeout(800);
    if (process.env.CHECK_SHOTS) await page.screenshot({ path: join(process.env.CHECK_SHOTS, "eink-settings.png") });
    await page.locator(".settings-row").getByRole("radio", { name: "Light" }).click();
    await page.waitForTimeout(400);
    check("on an e-ink device the author can still pick light", (await page.evaluate(() => document.documentElement.getAttribute("data-theme"))) === "light");
    await fetch(`${FAKE}/fake-eink`, { method: "POST", body: JSON.stringify({ eink: false }) });
    await page.locator(".settings-row").getByRole("radio", { name: "E-ink" }).click();
    await page.waitForTimeout(400);
    check("and any device can pick e-ink", (await page.evaluate(() => document.documentElement.getAttribute("data-theme"))) === "eink");
    await page.locator(".settings-row").getByRole("radio", { name: "Follow the system" }).click();
    await page.reload();
    await page.waitForTimeout(1500);
    check("a device that isn't e-ink follows the system's light or dark", (await page.evaluate(() => document.documentElement.getAttribute("data-theme"))) === "light");
    await page.setViewportSize({ width: 1200, height: 800 });

    // Spec: BLK-9, BLK-10
    {
      await page.goto(APP);
      await page.locator(".tree-new").click();
      await page.waitForTimeout(600);
      await page.locator(".page-title").fill("Model training");
      await page.locator(".bn-editor").click();
      await page.keyboard.press("Enter");
      await page.keyboard.type("Forkortelser:");
      await page.keyboard.press("Enter");
      await page.keyboard.type("- BPE: Byte Pair encoding");
      await page.waitForTimeout(1000);

      // Click the empty first paragraph above "Forkortelser:" and remove it with Backspace (BLK-10).
      await page.locator(".bn-editor .bn-block-outer").first().locator(".bn-inline-content").click();
      await page.waitForTimeout(200);
      const beforeBlocks = await page.locator(".bn-editor > .bn-block-group > .bn-block-outer").count();
      await page.keyboard.press("Backspace");
      await page.waitForTimeout(800);
      const afterBlocks = await page.locator(".bn-editor > .bn-block-group > .bn-block-outer").count();
      const firstText = await page.locator(".bn-editor > .bn-block-group > .bn-block-outer").first().innerText();
      check(
        "Backspace removes an empty first paragraph when blocks follow it",
        beforeBlocks === 3 && afterBlocks === 2 && firstText.trim() === "Forkortelser:",
        JSON.stringify({ beforeBlocks, afterBlocks, firstText }),
      );

      // Turn "Forkortelser:" from a paragraph into Heading 1 via the block handle menu (BLK-9).
      const targetRow = (await q(`SELECT b.id FROM blocks b JOIN blocks pg ON pg.id = b.parent_id WHERE json_extract(pg.props,'$.title') = 'Model training' AND b.content LIKE '%Forkortelser:%' AND b.deleted_at IS NULL`))[0];
      await page.locator(".bn-block-content", { hasText: "Forkortelser:" }).first().hover();
      await page.waitForTimeout(300);
      await page.locator(".bn-side-menu [draggable='true']").first().click();
      await page.waitForTimeout(300);
      await page.getByRole("menuitem", { name: "Turn into" }).hover();
      await page.waitForTimeout(300);
      await page.getByRole("menuitem", { name: "Heading 1" }).click();
      await page.waitForTimeout(900);
      check(
        "handle menu turns an existing paragraph into Heading 1 keeping its text",
        (await page.locator(".bn-editor h1", { hasText: "Forkortelser:" }).count()) === 1,
      );
      const h1Row = (await q(`SELECT id, type, props FROM blocks WHERE id = '${targetRow?.id}'`))[0];
      check(
        "turning a block into another type keeps its block id in storage",
        h1Row?.type === "heading" && JSON.parse(h1Row.props).level === 1,
        JSON.stringify(h1Row),
      );

      // Turn Heading 1 into Standout and then Checklist via the selection formatting toolbar (BLK-9).
      await page.locator(".bn-editor h1", { hasText: "Forkortelser:" }).selectText();
      await page.waitForTimeout(300);
      await page.locator(".bn-formatting-toolbar").getByRole("button", { name: "Heading 1" }).click();
      await page.waitForTimeout(250);
      await page.getByRole("menuitem", { name: "Standout" }).click();
      await page.waitForTimeout(900);
      check(
        "formatting toolbar turns Heading 1 into a Standout block",
        (await page.locator(".bn-editor .standout-block", { hasText: "Forkortelser:" }).count()) === 1,
      );
      await page.locator(".bn-editor .standout-block .bn-inline-content").selectText();
      await page.waitForTimeout(300);
      await page.locator(".bn-formatting-toolbar").getByRole("button", { name: "Standout" }).click();
      await page.waitForTimeout(250);
      await page.getByRole("menuitem", { name: "Code block" }).click();
      await page.waitForTimeout(900);
      const codeRow = (await q(`SELECT type, content FROM blocks WHERE id = '${targetRow?.id}'`))[0];
      check(
        "formatting toolbar turns a Standout block into a Code block keeping its text",
        codeRow?.type === "code" && codeRow.content.includes("Forkortelser:"),
        JSON.stringify(codeRow),
      );

      // Spec: APP-21, APP-22, APP-23
      check("tab bar stays hidden while only one tab is open", (await page.locator(".tab-bar").count()) === 0);
      const ctrlMod = process.platform === "darwin" ? "Meta" : "Control";
      await page.locator(".tree-row .tree-link", { hasText: "Simple types" }).first().click({ modifiers: [ctrlMod] });
      await page.waitForTimeout(400);
      check(
        "Ctrl/Cmd+clicking a link opens a background tab and reveals the tab bar without leaving the current page",
        (await page.locator(".tab-bar .app-tab").count()) === 2 &&
          (await page.locator(".page-title").inputValue()) === "Model training",
      );
      await page.locator(".tab-bar .tab-bar-split").click();
      await page.waitForTimeout(600);
      check(
        "splitting moves the tab into a second side-by-side pane with a draggable divider",
        (await page.locator(".workspace-pane").count()) === 2 &&
          (await page.locator(".pane-divider").count()) === 1,
      );
      await page.locator('.workspace-pane[data-pane-id="right"] .app-tab-close').first().click();
      await page.waitForTimeout(500);
      check(
        "closing a split pane's last tab collapses back to one pane and hides the single-tab bar",
        (await page.locator(".workspace-pane").count()) === 1 &&
          (await page.locator(".tab-bar").count()) === 0,
      );
      await page.locator(".tree-row .tree-link", { hasText: "Simple types" }).first().click({ modifiers: [ctrlMod] });
      await page.waitForTimeout(400);
      await page.locator(".tab-bar .app-tab", { hasText: "Simple types" }).click();
      await page.waitForTimeout(600);
      check("clicking a queued tab switches to it", (await page.locator(".page-title").inputValue()) === "Simple types");
      await page.locator(".tab-bar .app-tab.active .app-tab-close").click();
      await page.waitForTimeout(500);
      check(
        "closing back down to one tab hides the tab bar and returns to the remaining tab",
        (await page.locator(".tab-bar").count()) === 0 && (await page.locator(".page-title").inputValue()) === "Model training",
      );

      // Spec: BLK-11, HOME-9
      await page.locator(".bn-editor p").last().click();
      await page.keyboard.press("End");
      await page.keyboard.type(" Need to unpack ??irreducible loss?? soon.");
      await page.waitForTimeout(900);
      check(
        "typing ??phrase?? turns the phrase into an inline revisit mark while trailing text stays plain",
        (await page.locator(".bn-editor mark.revisit-mark", { hasText: "irreducible loss" }).count()) === 1,
      );
      await page.goto(APP);
      await page.waitForTimeout(800);
      check(
        "Home lists revisit-marked phrases with their surrounding context and page",
        (await page.locator(".home-revisit-card", { hasText: "irreducible loss" }).count()) >= 1,
      );
      await page.locator(".home-revisit-card", { hasText: "irreducible loss" }).first().click();
      await page.waitForURL(/\/page\/blk_.*#blk_/);
      await page.waitForTimeout(700);
      await page.locator(".bn-editor mark.revisit-mark", { hasText: "irreducible loss" }).first().click();
      await page.waitForTimeout(300);
      await page.locator(".revisit-popover").getByRole("button", { name: "Clear mark" }).click();
      await page.waitForTimeout(900);
      check(
        "clearing a revisit mark keeps the prose and removes the mark",
        (await page.locator(".bn-editor mark.revisit-mark", { hasText: "irreducible loss" }).count()) === 0,
      );
    }

    check("no errors in the console", errors.length === 0, errors.slice(0, 3).join(" | "));
  } finally {
    await browser.close();
    for (const s of servers) s.kill();
    rmSync(dir, { recursive: true, force: true });
  }
  console.log(failures === 0 ? "\nall checks passed" : `\n${failures} check(s) failed`);
  process.exit(failures === 0 ? 0 : 1);
})();
