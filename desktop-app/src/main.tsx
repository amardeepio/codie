import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import { applyStoredTheme } from "./lib/theme";
import "katex/dist/katex.min.css";
import "./styles.css";

// Apply the saved theme before the first React paint; the sidecar only sends
// palettes after it connects, which would otherwise leave the dark CSS
// fallback on screen for a few seconds at startup.
applyStoredTheme();

const root = document.getElementById("root");
if (!root) {
  throw new Error("missing #root element");
}

createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
