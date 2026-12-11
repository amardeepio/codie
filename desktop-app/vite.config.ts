import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// Tauri runs the webview against this dev server; the port is fixed so
// `tauri.conf.json` can point at it without guessing.
export default defineConfig({
  plugins: [react()],
  clearScreen: false,
  server: {
    host: "127.0.0.1",
    port: 1420,
    strictPort: true,
  },
  build: {
    // macOS 13 ships Safari 16.4; keep the bundle within that engine.
    target: "safari16",
    sourcemap: true,
    rollupOptions: {
      output: {
        // Keep the editor out of the entry chunk so the shell loads first and
        // vendor code stays cacheable.
        manualChunks: {
          react: ["react", "react-dom"],
          codemirror: [
            "@codemirror/state",
            "@codemirror/view",
            "@codemirror/commands",
            "@codemirror/language",
          ],
          markdown: ["@codemirror/lang-markdown", "react-markdown", "remark-gfm"],
          math: ["katex", "rehype-katex", "remark-math"],
        },
      },
    },
  },
});
