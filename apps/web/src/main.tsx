import "./validation-config";
import { StrictMode, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { resolveApiUrl } from "./api-config";
import "./styles.css";

const root = document.getElementById("root");
if (!root) throw new Error("Missing application root.");

const render = (app: ReactNode) => createRoot(root).render(<StrictMode>{app}</StrictMode>);

// The demo is chosen by the address of the page, before anything else: it needs no API and no token.
if (new URLSearchParams(window.location.search).has("demo")) {
  void import("./demo/reader").then(({ demoConnection, recordedAt }) => render(<App apiUrl="" demo={{ connection: demoConnection, recordedAt }} />));
} else render(<App apiUrl={resolveApiUrl(import.meta.env.VITE_API_URL, import.meta.env.DEV)} />);
