import { createRoot } from "react-dom/client";
import { preloadMarkdownCore } from "@chili/markdown";
import { App } from "./App.js";
import "@chili/markdown/markdown.css";
import "./styles.css";

preloadMarkdownCore();
const root = document.getElementById("root");
if (!root) throw new Error("The control page root is missing.");
createRoot(root).render(<App />);
