import { useEffect, useState } from "react";
import { isHealthResponse } from "@heisenscope/shared";
import { resolveApiUrl } from "./api-config";

type ConnectionState = "loading" | "success" | "error";

const apiUrl = resolveApiUrl(import.meta.env.VITE_API_URL, import.meta.env.DEV);

export function App() {
  const [state, setState] = useState<ConnectionState>("loading");
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    const timeout = setTimeout(() => {
      if (!controller.signal.aborted) {
        setState("error");
        controller.abort();
      }
    }, 10_000);

    async function checkApi() {
      try {
        const response = await fetch(`${apiUrl}/health`, {
          signal: controller.signal,
          cache: "no-store",
        });
        if (!response.ok || !isHealthResponse(await response.json())) {
          throw new Error("Invalid health response");
        }
        if (!controller.signal.aborted) setState("success");
      } catch {
        if (!controller.signal.aborted) setState("error");
      } finally {
        clearTimeout(timeout);
      }
    }

    void checkApi();
    return () => {
      clearTimeout(timeout);
      controller.abort();
    };
  }, [attempt]);

  return (
    <main>
      <h1>Heisenscope</h1>
      <p>Flaky-test detection for Jest and Vitest.</p>
      {state === "loading" && <p role="status">Checking API connection…</p>}
      {state === "success" && <p role="status">API is reachable.</p>}
      {state === "error" && (
        <>
          <p role="alert">Could not connect to the API.</p>
          <button onClick={() => {
            setState("loading");
            setAttempt((previous) => previous + 1);
          }}>
            Retry
          </button>
        </>
      )}
    </main>
  );
}
