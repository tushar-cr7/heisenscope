import { config } from "zod";

// The demo's security policy forbids eval. zod tries it once, while building schemas, and the browser reports
// that attempt although zod catches it. So this has to be the first module the dashboard imports.
config({ jitless: true });
