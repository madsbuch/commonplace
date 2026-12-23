import { useState } from "react";

// Spec: BLK-8
/**
 * Whether a block that folds to one line is folded, and the way to switch it.
 * On a page being edited it's the block's own prop, kept and synced with it;
 * on one that's only read, it's folded for this reading alone.
 */
export function useCollapsed(stored: boolean, editable: boolean, keep: (collapsed: boolean) => void): [boolean, () => void] {
  const [reading, setReading] = useState(stored);
  return editable ? [stored, () => keep(!stored)] : [reading, () => setReading((v) => !v)];
}

/** The prop as a row holds it: only when folded, so blocks from before it aren't written again. */
export const collapsedProp = (v: unknown): { collapsed?: true } => (v === true ? { collapsed: true } : {});
