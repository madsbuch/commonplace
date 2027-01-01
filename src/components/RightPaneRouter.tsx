// Spec: APP-23
import { useEffect, useRef, useState } from "react";
import { createMemoryRouter, RouterProvider } from "react-router-dom";
import { setRightPaneNavigate, syncPaneTabAddress } from "../lib/tabs";
import { normalizeTabAddress } from "../lib/tabsModel";
import { SCREEN_ROUTES } from "../router";

/**
 * Independent in-memory data router for the right split tab group, rendered as
 * a sibling of the left pane's `<RouterProvider>` (never nested inside another
 * `<Router>`).
 */
export function RightPaneRouter(props: { activeTabId: string; activeAddress: string }) {
  const [memoryRouter] = useState(() =>
    createMemoryRouter(SCREEN_ROUTES, {
      initialEntries: [normalizeTabAddress(props.activeAddress)],
    }),
  );
  const prevTabIdRef = useRef(props.activeTabId);

  useEffect(() => {
    setRightPaneNavigate((to, opts) => {
      if (opts?.replace) void memoryRouter.navigate(to, { replace: true });
      else void memoryRouter.navigate(to);
    });
    const loc = memoryRouter.state.location;
    syncPaneTabAddress("right", `${loc.pathname}${loc.search}${loc.hash}`);
    const unsub = memoryRouter.subscribe((state) => {
      const l = state.location;
      syncPaneTabAddress("right", `${l.pathname}${l.search}${l.hash}`);
    });
    return () => {
      unsub();
      setRightPaneNavigate(null);
    };
  }, [memoryRouter]);

  useEffect(() => {
    if (prevTabIdRef.current === props.activeTabId) return;
    prevTabIdRef.current = props.activeTabId;
    const loc = memoryRouter.state.location;
    const currentFull = normalizeTabAddress(`${loc.pathname}${loc.search}${loc.hash}`);
    const targetFull = normalizeTabAddress(props.activeAddress);
    if (currentFull !== targetFull) {
      void memoryRouter.navigate(targetFull, { replace: true });
    }
  }, [memoryRouter, props.activeAddress, props.activeTabId]);

  return <RouterProvider router={memoryRouter} />;
}
