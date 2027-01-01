import { createContext, useContext } from "react";
import type { PaneId } from "./tabsModel";

export interface PaneContextValue {
  paneId: PaneId;
  paneWidth: number | null;
}

export const PaneContext = createContext<PaneContextValue>({
  paneId: "left",
  paneWidth: null,
});

export function usePaneContext(): PaneContextValue {
  return useContext(PaneContext);
}
