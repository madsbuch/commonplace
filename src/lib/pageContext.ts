import { createContext, useContext } from "react";

/** The page currently open in PageEditor, or null outside one (e.g. History). */
export const CurrentPageIdContext = createContext<string | null>(null);

export function useCurrentPageId(): string | null {
  return useContext(CurrentPageIdContext);
}
