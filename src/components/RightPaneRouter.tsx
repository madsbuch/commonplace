// Spec: APP-23
import { useEffect, useRef } from "react";
import { MemoryRouter, useLocation, useNavigate, useRoutes } from "react-router-dom";
import { setRightPaneNavigate, syncPaneTabAddress } from "../lib/tabs";
import { normalizeTabAddress } from "../lib/tabsModel";
import { SCREEN_ROUTES } from "../screenRoutes";

function RightPaneSwitch(props: { activeTabId: string; activeAddress: string }) {
  const navigate = useNavigate();
  const location = useLocation();
  const prevTabIdRef = useRef(props.activeTabId);

  useEffect(() => {
    setRightPaneNavigate((to, opts) => {
      if (opts?.replace) void navigate(to, { replace: true });
      else void navigate(to);
    });
    return () => setRightPaneNavigate(null);
  }, [navigate]);

  useEffect(() => {
    if (prevTabIdRef.current === props.activeTabId) return;
    prevTabIdRef.current = props.activeTabId;
    const currentFull = normalizeTabAddress(`${location.pathname}${location.search}${location.hash}`);
    const targetFull = normalizeTabAddress(props.activeAddress);
    if (currentFull !== targetFull) {
      void navigate(targetFull, { replace: true });
    }
  }, [location.hash, location.pathname, location.search, navigate, props.activeAddress, props.activeTabId]);

  useEffect(() => {
    const full = `${location.pathname}${location.search}${location.hash}`;
    syncPaneTabAddress("right", full);
  }, [location.hash, location.pathname, location.search]);

  return useRoutes(SCREEN_ROUTES);
}

/** Independent in-memory router for the right split tab group. */
export function RightPaneRouter(props: { activeTabId: string; activeAddress: string }) {
  const initialEntriesRef = useRef([normalizeTabAddress(props.activeAddress)]);
  return (
    <MemoryRouter initialEntries={initialEntriesRef.current}>
      <RightPaneSwitch activeTabId={props.activeTabId} activeAddress={props.activeAddress} />
    </MemoryRouter>
  );
}
