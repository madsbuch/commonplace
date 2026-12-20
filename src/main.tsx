import { StrictMode, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { RouterProvider } from "react-router-dom";
import { MantineProvider } from "@mantine/core";
import "@mantine/core/styles.css";
import "katex/dist/katex.min.css";
// Spec: APP-6
import "@fontsource-variable/literata";
import "@fontsource-variable/literata/wght-italic.css";
import "@fontsource-variable/inter";
import { router } from "./router";
import { installTheme, useColorScheme, useEink } from "./lib/theme";
import { installDiagnostics, noteScreen } from "./lib/diagnostics";
import "./lib/syncBoot";
import { watchStylus } from "./lib/stylus";
import "./App.css";

// Spec: DIAG-1, DIAG-2
// First, so what goes wrong while starting is noted too; then every screen opened.
installDiagnostics();
noteScreen(router.state.location.pathname, router.state.location.search);
router.subscribe((s) => noteScreen(s.location.pathname, s.location.search));

// Before the first render, so a pinned theme never flashes the other one.
installTheme();
// Spec: DRAW-10, DRAW-11
watchStylus();

/** Mantine (and BlockNote's menus with it) in the app's theme, not its own guess. */
function Themed(props: { children: ReactNode }) {
  const scheme = useColorScheme();
  // Spec: APP-17
  // On e-ink, Mantine's buttons and switches are black, not orange turned grey.
  const primaryColor = useEink() ? "dark" : "orange";
  return (
    <MantineProvider forceColorScheme={scheme} theme={{ fontFamily: "var(--font-ui)", primaryColor }}>
      {props.children}
    </MantineProvider>
  );
}

const root = document.getElementById("root");
if (!root) throw new Error("index.html has no #root element");

createRoot(root).render(
  <StrictMode>
    <Themed>
      <RouterProvider router={router} />
    </Themed>
  </StrictMode>,
);
