import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { App } from "./App.js";
import { createReviewApi } from "./api.js";
import "./styles.css";

const root = document.getElementById("root");
if (!root) throw new Error("Missing #root element");

try {
  const api = createReviewApi();
  createRoot(root).render(<StrictMode><App api={api} /></StrictMode>);
} catch (error) {
  root.textContent = error instanceof Error ? error.message : String(error);
}
