import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "@atliq/ui/styles.css";
import "./styles/console.css";
import "./styles/editor.css";
import "./styles/pages.css";
import { App } from "./app/App";

const root = document.getElementById("root");
if (!root) throw new Error("The page has no #root element");
createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
