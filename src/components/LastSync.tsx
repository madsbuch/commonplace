import { useEffect, useState } from "react";
import { NavLink } from "react-router-dom";
import { getSyncStatus, lastSyncLine, onSyncStatus, transferSidebarLine, type SyncStatus } from "../lib/sync";
import { SyncIcon } from "./Icons";
import { useTransfer } from "./SyncTransfer";

// Spec: SYN-26, SYN-29
/**
 * The sidebar's line on when this device last synced, or, while a sync moves
 * rows, which way and how much; opens Settings → Sync.
 */
export function LastSync() {
  const [status, setStatus] = useState<SyncStatus | null>(null);
  const transfer = useTransfer();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    let live = true;
    const load = () =>
      getSyncStatus()
        .then((s) => {
          if (!live) return;
          setStatus(s);
          setNow(Date.now());
        })
        .catch(() => undefined);
    void load();
    const off = onSyncStatus(() => void load());
    // "5 min ago" moves on by itself.
    const tick = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => {
      live = false;
      off();
      window.clearInterval(tick);
    };
  }, []);
  if (!status) return null;
  return (
    <NavLink to="/settings/sync" end className="sidebar-sync">
      <SyncIcon />
      {transfer ? transferSidebarLine(transfer) : lastSyncLine(status, now)}
    </NavLink>
  );
}
