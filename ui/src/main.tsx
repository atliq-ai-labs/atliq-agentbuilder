import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "@atliq/ui/styles.css";
import "./styles/console.css";
import "./styles/editor.css";
import "./styles/pages.css";
import { App } from "./app/App";

const root = document.getElementById("root");
if (!root) throw new Error("The page has no #root element");
const container: HTMLElement = root;

/** The fonts the top bar uses, loaded before the first render (at most a moment) so the text does not shift when they arrive. */
async function fontsReady(): Promise<void> {
  if (typeof document === "undefined" || !("fonts" in document)) return;
  const wanted = Promise.all([
    document.fonts.load('500 14px "Inter"'),
    document.fonts.load('400 12px "Space Mono"'),
    document.fonts.load('italic 400 40px "Instrument Serif"'),
  ]);
  await Promise.race([wanted, new Promise((resolve) => window.setTimeout(resolve, 1200))]);
}

void fontsReady()
  .catch(() => undefined)
  .then(() => {
    createRoot(container).render(
      <StrictMode>
        <App />
      </StrictMode>,
    );
  });
