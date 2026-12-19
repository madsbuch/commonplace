// Sync's start-up, imported once from main.tsx for its effects:
// - when the database opens, before anything writes to it, a copy of it
//   from elsewhere takes a new device id (src-tauri/src/sync/instance.rs);
// - then sync starts: listening, discovery, and syncing after every change;
// - another device's data arriving refreshes whatever the screens show.
//
// Outside the Tauri shell (a plain `bun run dev` in a browser) there is no
// backend to talk to; failures are logged and the app carries on.

import { getDb, onDatabaseOpen } from "./db";
import { notifyTablesChanged } from "./live";
import { followAudio, resumeRecordings } from "./audio";
import { migrateStandaloneChats } from "./chatMigration";
import { followLeanChecks } from "./lean";
import { startLibraryIndexing } from "./librarySearch";
import { followTeasers } from "./teaser";
import { checkInstance, onSyncChanged, onSyncStatus, startSync } from "./sync";
import { announceNearby } from "./lan";

onDatabaseOpen(async () => {
  try {
    await checkInstance();
  } catch (e) {
    console.warn("Checking the database's instance failed", e);
  }
  startSync()
    // Spec: tandem.SYN-5
    // Once sync listens: announced nearby, and again whenever that changes.
    .then(() => {
      void announceNearby();
      onSyncStatus(() => void announceNearby());
    })
    .catch((e: unknown) => console.warn("Sync didn't start", e));
  // Spec: AUD-6
  resumeRecordings().catch((e: unknown) => console.warn("Recordings didn't resume", e));
  // Spec: CHAT-1
  migrateStandaloneChats().catch((e: unknown) => console.warn("Standalone chats didn't migrate", e));
  // Spec: SRCH-3, SRCH-4
  startLibraryIndexing();
  // Spec: LIB-41
  followTeasers();
});

onSyncChanged(() => notifyTablesChanged("all"));
// Spec: LEAN-6
followLeanChecks();
followAudio();

// Open the database now, so sync starts even before a screen reads anything.
getDb().catch((e: unknown) => console.warn("The database didn't open", e));
