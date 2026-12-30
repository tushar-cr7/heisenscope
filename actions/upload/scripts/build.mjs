import { build } from "esbuild";
import { fileURLToPath, URL } from "node:url";

const options = {
  absWorkingDir: fileURLToPath(new URL("../", import.meta.url)),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node24",
  legalComments: "inline",
  logLevel: "info",
};
await build({ ...options, entryPoints: ["src/main.ts"], outfile: "dist/index.js" });
// The gate shares the report parser with the upload, so that both derive the same test keys.
await build({ ...options, entryPoints: ["src/quarantine/main.ts"], outfile: "../quarantine/dist/index.js" });
