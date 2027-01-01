import { lazy, Suspense, type ReactNode } from "react";
import { Navigate, type RouteObject } from "react-router-dom";

// Each screen is its own chunk, loaded when first opened.
const HomePage = lazy(() => import("./screens/HomePage"));
const PagePage = lazy(() => import("./screens/PagePage"));
const HistoryPage = lazy(() => import("./screens/HistoryPage"));
const DiagnosticsPage = lazy(() => import("./screens/DiagnosticsPage"));
const UpdatesPage = lazy(() => import("./screens/UpdatesPage"));
const SettingsPage = lazy(() => import("./screens/SettingsPage"));
const AiSettingsPage = lazy(() => import("./screens/AiSettingsPage"));
const LeanSettingsPage = lazy(() => import("./screens/LeanSettingsPage"));
const VoiceSettingsPage = lazy(() => import("./screens/VoiceSettingsPage"));
const SearchSettingsPage = lazy(() => import("./screens/SearchSettingsPage"));
const SyncPage = lazy(() => import("./screens/SyncPage"));
const CostsPage = lazy(() => import("./screens/CostsPage"));
const LibraryPage = lazy(() => import("./screens/LibraryPage"));
const LibraryItemPage = lazy(() => import("./screens/LibraryItemPage"));
const PersonPage = lazy(() => import("./screens/PersonPage"));
const InstitutionPage = lazy(() => import("./screens/InstitutionPage"));
const ChatPage = lazy(() => import("./screens/ChatPage"));
const MemoryPage = lazy(() => import("./screens/MemoryPage"));
const AudioPage = lazy(() => import("./screens/AudioPage"));
const RecordingPage = lazy(() => import("./screens/RecordingPage"));
const DrawingPage = lazy(() => import("./screens/DrawingPage"));

function screen(node: ReactNode) {
  return <Suspense fallback={null}>{node}</Suspense>;
}

/**
 * Shared route table mounted inside both the primary browser router (left pane)
 * and the split workspace's right-pane `<MemoryRouter>` (APP-23).
 */
export const SCREEN_ROUTES: RouteObject[] = [
  { path: "/", element: screen(<HomePage />) },
  { path: "/page/:id", element: screen(<PagePage />) },
  { path: "/page/:id/history", element: screen(<HistoryPage />) },
  { path: "/library", element: screen(<LibraryPage />) },
  { path: "/library/:id", element: screen(<LibraryItemPage />) },
  { path: "/library/people/:id", element: screen(<PersonPage />) },
  { path: "/library/institutions/:id", element: screen(<InstitutionPage />) },
  // Spec: DRAW-7
  { path: "/drawing/:id", element: screen(<DrawingPage />) },
  { path: "/chats/:id", element: screen(<ChatPage />) },
  { path: "/memory", element: screen(<MemoryPage />) },
  // Spec: AUD-1, AUD-12
  { path: "/audio", element: screen(<AudioPage />) },
  { path: "/audio/:id", element: screen(<RecordingPage />) },
  { path: "/settings", element: screen(<SettingsPage />) },
  // Spec: APP-8
  { path: "/settings/ai", element: screen(<AiSettingsPage />) },
  { path: "/settings/lean", element: screen(<LeanSettingsPage />) },
  // Spec: VOICE-4
  { path: "/settings/voice", element: screen(<VoiceSettingsPage />) },
  // Spec: SRCH-7
  { path: "/settings/search", element: screen(<SearchSettingsPage />) },
  { path: "/settings/sync", element: screen(<SyncPage />) },
  { path: "/settings/costs", element: screen(<CostsPage />) },
  // Spec: APP-14
  { path: "/settings/updates", element: screen(<UpdatesPage />) },
  // Spec: DIAG-3
  { path: "/settings/diagnostics", element: screen(<DiagnosticsPage />) },
  { path: "/sync", element: <Navigate to="/settings/sync" replace /> },
  { path: "/costs", element: <Navigate to="/settings/costs" replace /> },
];
