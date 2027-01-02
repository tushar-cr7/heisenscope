import react from "@vitejs/plugin-react";
import { loadEnv } from "vite";
import { defineConfig } from "vitest/config";
import { resolveApiUrl } from "./src/api-config.ts";

const localServer = { host: "127.0.0.1", port: 5173, strictPort: true };

export default defineConfig(({ command, mode }) => {
  if (command === "build") {
    const env = loadEnv(mode, process.cwd(), "VITE_");
    resolveApiUrl(env.VITE_API_URL, false);
  }

  return {
    plugins: [react()],
    // The demo's security policy allows files of this site only, so nothing may be inlined as a data: address.
    build: { assetsInlineLimit: 0 },
    server: localServer,
    preview: localServer,
    test: { environment: "jsdom", setupFiles: "./test/setup.ts", testTimeout: 20_000 },
  };
});
