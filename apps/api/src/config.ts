import { z } from "zod";
import { providerNames, type ProviderName } from "./diagnosis/providers.js";
import { QUEUE_PREFIX } from "./queue/names.js";

function isHttpOrigin(value: string): boolean {
  try {
    const url = new URL(value);
    return (url.protocol === "http:" || url.protocol === "https:") && url.origin === value;
  } catch {
    return false;
  }
}

export function explicitDatabaseName(uri: string): string {
  const encoded = /^mongodb(?:\+srv)?:\/\/[^/?#]+\/([^/?#]+)(?:\?[^#]*)?$/.exec(uri)?.[1];
  let name = "";
  try { if (encoded) name = decodeURIComponent(encoded); } catch { /* invalid encoding */ }
  if (!name || Buffer.byteLength(name, "utf8") > 63 || /[\p{Cc}\p{Cs}\s/\\."$*<>:|?]/u.test(name) ||
    ["admin", "local", "config"].includes(name.toLowerCase())) {
    throw new Error("MONGODB_URI requires an explicit application database name.");
  }
  return name;
}

function isRedisUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (url.protocol === "redis:" || url.protocol === "rediss:") && url.hostname !== "" && /^(?:\/[0-9]{0,3})?$/.test(url.pathname);
  } catch {
    return false;
  }
}

const loopback = (host: string) => /^(?:localhost|127\.0\.0\.1|\[?::1\]?)$/i.test(host);

/** Whether this URI authenticates and encrypts. A server on this computer needs neither. */
function isProtectedMongo(uri: string): boolean {
  const [, srv, credentials, hosts = "", query = ""] = /^mongodb(\+srv)?:\/\/(?:([^@/]+)@)?([^/]+)\/[^?]*\??(.*)$/.exec(uri) ?? [];
  const options = new Map([...new URLSearchParams(query)].map(([key, value]) => [key.toLowerCase(), value.toLowerCase()]));
  // Encryption that accepts any certificate protects against nobody.
  if (["tlsinsecure", "tlsallowinvalidcertificates", "tlsallowinvalidhostnames"].some(key => (options.get(key) ?? "false") !== "false")) return false;
  if (!srv && hosts.split(",").every(host => loopback(host.replace(/:[0-9]+$/, "")))) return true;
  const switches = ["tls", "ssl"].flatMap(key => options.get(key) ?? []);
  const encrypted = switches.length ? switches.every(value => value === "true") : srv !== undefined; // SRV turns TLS on.
  return encrypted && (credentials !== undefined || options.get("authmechanism") === "mongodb-x509");
}

/** Railway encrypts its private network itself, so only a password is needed there. */
function isProtectedRedis(value: string): boolean {
  const { protocol, hostname, password } = new URL(value);
  return loopback(hostname) || (password !== "" && (protocol === "rediss:" || hostname.endsWith(".railway.internal")));
}

const optional = (pattern: RegExp) => z.string().trim().transform(value => value || undefined).pipe(z.string().regex(pattern).optional()).optional();
const apiKey = optional(/^[\x21-\x7E]{8,512}$/), modelName = optional(/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/);

const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  HOST: z.string().trim().min(1).optional(),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  CORS_ORIGINS: z.string()
    .transform((value) => value.split(",").map((origin) => origin.trim()).filter(Boolean))
    .pipe(z.array(z.string().refine(isHttpOrigin)))
    .optional(),
  MONGODB_URI: z.string().trim()
    .transform((value) => value || undefined)
    .pipe(z.string().regex(/^mongodb(?:\+srv)?:\/\/\S+$/).refine((value) => {
      try { explicitDatabaseName(value); return true; } catch { return false; }
    }).optional())
    .optional(),
  REDIS_URL: z.string().trim()
    .transform((value) => value || undefined)
    .pipe(z.string().refine(isRedisUrl).optional())
    .optional(),
  WORKER_HEALTH_PORT: z.coerce.number().int().min(1).max(65535).optional(),
  SCORING_QUEUE_PREFIX: z.string().trim().regex(/^[A-Za-z0-9_-]{1,64}$/).default(QUEUE_PREFIX),
  // Language models for root-cause hypotheses. Without a key, only the built-in rules answer.
  GEMINI_API_KEY: apiKey, GEMINI_MODEL: modelName, GROQ_API_KEY: apiKey, GROQ_MODEL: modelName,
  OPENROUTER_API_KEY: apiKey, OPENROUTER_MODEL: modelName,
  LLM_DAILY_CALLS: z.coerce.number().int().min(0).max(1000).default(50),
}).superRefine((env, context) => {
  const refuse = (field: string) => { context.addIssue({ code: "custom", path: [field] }); };
  for (const name of ["GEMINI", "GROQ", "OPENROUTER"] as const) if (!env[`${name}_API_KEY`] !== !env[`${name}_MODEL`]) refuse(`${name}_MODEL`);
  // OpenRouter marks its free models. Any other would be charged.
  if (env.OPENROUTER_MODEL && !env.OPENROUTER_MODEL.endsWith(":free")) refuse("OPENROUTER_MODEL");
  if (env.NODE_ENV !== "production") return;
  if (env.CORS_ORIGINS?.some(origin => !origin.startsWith("https:"))) refuse("CORS_ORIGINS");
  if (env.MONGODB_URI && !isProtectedMongo(env.MONGODB_URI)) refuse("MONGODB_URI");
  if (env.REDIS_URL && !isProtectedRedis(env.REDIS_URL)) refuse("REDIS_URL");
});

/** Names the settings that are wrong and never their values, so it may be printed. */
export class ConfigurationError extends Error {}

export function parseEnv(env: NodeJS.ProcessEnv) {
  const result = envSchema.safeParse(env);
  if (!result.success) {
    const fields = new Set(result.error.issues.map((issue) => String(issue.path[0])));
    // Values and driver errors can contain database credentials.
    throw new ConfigurationError(`Invalid environment configuration: ${[...fields].join(", ")}`);
  }

  const { NODE_ENV, HOST, CORS_ORIGINS, GEMINI_API_KEY, GEMINI_MODEL, GROQ_API_KEY, GROQ_MODEL, OPENROUTER_API_KEY, OPENROUTER_MODEL, ...config } = result.data;
  const settings: Record<ProviderName, [string | undefined, string | undefined]> =
    { gemini: [GEMINI_API_KEY, GEMINI_MODEL], groq: [GROQ_API_KEY, GROQ_MODEL], openrouter: [OPENROUTER_API_KEY, OPENROUTER_MODEL] };
  const production = NODE_ENV === "production";
  return {
    ...config,
    // In the order in which they are asked.
    LLM_PROVIDERS: providerNames.flatMap(name => {
      const [apiKey, model] = settings[name];
      return apiKey && model ? [{ name, model, apiKey }] : [];
    }),
    HOST: HOST ?? (production ? "0.0.0.0" : "127.0.0.1"),
    CORS_ORIGINS: CORS_ORIGINS ?? (production ? [] : ["http://localhost:5173", "http://127.0.0.1:5173"]),
  };
}
