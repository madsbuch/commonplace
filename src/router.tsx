import { createBrowserRouter } from "react-router-dom";
import { Layout } from "./components/Layout";
import { SCREEN_ROUTES } from "./screenRoutes";

/**
 * Every screen has an address:
 * - `/`: the start page (HOME-1)
 * - `/page/:id`: a page, `#blk_…` scrolls to one of its blocks
 * - `/page/:id/history`: the page as it was
 * - `/library`, `/library/:id`: the papers and books, and one of them
 * - `/library/people/:id`, `/library/institutions/:id`: a person, an institution
 * - `/drawing/:id`: a drawing block full screen
 * - `/chats/:id`, `/memory`: one chat block expanded full screen, and the assistant's memory
 * - `/audio`, `/audio/:id`: the audio library, and one recording in the player
 * - `/settings`, and nested in it `/settings/ai`, `/settings/lean`,
 *   `/settings/voice`, `/settings/sync`, `/settings/costs`, `/settings/updates`
 *   and `/settings/diagnostics` (`/sync` and `/costs` lead there)
 */
export const router = createBrowserRouter([
  {
    element: <Layout />,
    children: SCREEN_ROUTES,
  },
]);
