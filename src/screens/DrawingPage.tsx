import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { useNavigate, useParams } from "react-router-dom";
import { DrawingSheet } from "../components/DrawingSheet";
import { pageOfBlock } from "../lib/book";
import { putKeyboardAway } from "../lib/keyboard";
import { pagePath } from "../lib/navigation";

/** Whether the router has an entry of this app's before the current one (react-router keeps its index in history's state). */
function hasEarlierEntry(): boolean {
  const state: unknown = window.history.state;
  return typeof state === "object" && state !== null && "idx" in state && typeof state.idx === "number" && state.idx > 0;
}

// Spec: DRAW-6, DRAW-7
/**
 * A drawing block full screen, at `/drawing/<block id>`: the sheet as large
 * as the screen allows, over everything else. Done goes back to the page it's
 * on (to where it was, when the page is the screen before).
 */
export default function DrawingPage() {
  const { id = "" } = useParams();
  const navigate = useNavigate();
  const [pageId, setPageId] = useState<string | null>(null);

  // Spec: DRAW-12
  // The page's text may still have the focus underneath: its keyboard would take the pen.
  useEffect(() => putKeyboardAway(), []);

  useEffect(() => {
    let live = true;
    void pageOfBlock(id).then((p) => {
      if (live) setPageId(p);
    });
    return () => {
      live = false;
    };
  }, [id]);

  const done = () => {
    if (hasEarlierEntry()) void navigate(-1);
    else void navigate(pageId ? pagePath(pageId, id) : "/", { replace: true });
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") done();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  // Over everything, at the document's top level: nothing around the app's screens can hold it in.
  return createPortal(
    <div className="drawing-screen">
      <DrawingSheet
        blockId={id}
        where="full"
        editable
        toolsEnd={
          <button type="button" className="drawing-done" onClick={done}>
            Done
          </button>
        }
      />
    </div>,
    document.body,
  );
}
