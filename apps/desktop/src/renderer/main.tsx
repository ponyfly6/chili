import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { preloadMarkdownCore } from "@chili/markdown";
import { App } from "./App.js";
import { createElectronTransport } from "./electron-transport.js";
import { applyDesktopAppearance } from "./theme.js";
import "@chili/markdown/markdown.css";
import "./styles.css";
import "./conversation-design.css";
import "./work-presentation.css";
import "./desktop-workspace.css";
import "./appearance.css";

// The desktop loads chunks from disk, so Mermaid is warmed too.
preloadMarkdownCore({ diagrams: true });
const root = document.getElementById("root");
if (!root) throw new Error("Missing Chili desktop root");

async function start(): Promise<void> {
  applyDesktopAppearance(await window.chiliDesktop.invoke({ type: "appearance.get" }));
}

void start().catch(() => undefined).finally(() => {
  createRoot(root).render(
    <StrictMode>
      <App transport={createElectronTransport(window.chiliDesktop)} />
    </StrictMode>,
  );
});
