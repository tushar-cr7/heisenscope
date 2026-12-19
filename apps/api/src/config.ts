import { z } from "zod";

function isHttpOrigin(value: string): boolean {
  try {
    const url = new URL(value);
    return (url.protocol === "http:" || url.protocol === "https:") && url.origin === value;
  } catch {
    return false;
  }
}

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
    .pipe(z.string().regex(/^mongodb(?:\+srv)?:\/\/\S+$/).optional())
    .optional(),
});

export function parseEnv(env: NodeJS.ProcessEnv) {
  const result = envSchema.safeParse(env);
  if (!result.success) {
    const fields = result.error.issues.map((issue) => issue.path.join("."));
    // Values and driver errors can contain database credentials.
    throw new Error(`Invalid environment configuration: ${fields.join(", ")}`);
  }

  const { NODE_ENV, HOST, CORS_ORIGINS, ...config } = result.data;
  const production = NODE_ENV === "production";
  return {
    ...config,
    HOST: HOST ?? (production ? "0.0.0.0" : "127.0.0.1"),
    CORS_ORIGINS: CORS_ORIGINS ?? (production ? [] : ["http://localhost:5173", "http://127.0.0.1:5173"]),
  };
}
