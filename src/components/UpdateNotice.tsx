import { NavLink } from "react-router-dom";
import { useUpdater } from "../lib/updater";
import { sidebarUpdateLabel } from "../lib/updaterModel";
import { UpdateIcon } from "./Icons";

// Spec: APP-14
/** Subtle sidebar footer indicator shown when a newer build is ready or installing. */
export function UpdateNotice() {
  const state = useUpdater();
  const label = sidebarUpdateLabel(state);
  if (!label) return null;
  return (
    <NavLink to="/settings/updates" end className="sidebar-update">
      <UpdateIcon />
      {label}
    </NavLink>
  );
}
