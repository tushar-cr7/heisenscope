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
    server: localServer,
    preview: localServer,
    test: { environment: "jsdom", setupFiles: "./test/setup.ts" },
  };
});
