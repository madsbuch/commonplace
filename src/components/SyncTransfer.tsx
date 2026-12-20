import { useEffect, useState } from "react";
import { Text } from "@mantine/core";
import { getSyncStatus, messageProgress, onSyncProgress, onSyncStatus, transferLine, type Transfer } from "../lib/sync";

// Spec: SYN-29
/** The sync under way while it moves rows, live; null otherwise. */
export function useTransfer(): Transfer | null {
  const [transfer, setTransfer] = useState<Transfer | null>(null);
  useEffect(() => {
    let live = true;
    let heard = false;
    const off = onSyncProgress((t) => {
      heard = true;
      if (live) setTransfer(t);
    });
    // One already under way when the screen opened; and after each round,
    // should an event have gone astray.
    const load = () =>
      void getSyncStatus()
        .then((s) => {
          if (live && !heard) setTransfer(s.transfer);
          heard = false;
        })
        .catch(() => undefined);
    load();
    const offStatus = onSyncStatus(load);
    return () => {
      live = false;
      off();
      offStatus();
    };
  }, []);
  return transfer;
}

// Spec: SYN-29
/** How a sync moving rows stands, with a bar for a large row on its way. */
export function TransferProgress({ transfer }: { transfer: Transfer }) {
  const piece = messageProgress(transfer);
  return (
    <div className="sync-transfer" role="status" aria-label={`Syncing with ${transfer.peerName}`}>
      <Text size="sm">{transferLine(transfer)}</Text>
      {piece && (
        <>
          <div className="progress-bar" aria-hidden>
            <div style={{ width: `${Math.round(piece.part * 100)}%` }} />
          </div>
          <Text size="xs" c="dimmed">
            Large file: {piece.line}
          </Text>
        </>
      )}
    </div>
  );
}
