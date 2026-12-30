export function resolveApiUrl(value: string | undefined, development: boolean): string {
  const configuredUrl = value?.trim();
  if (!configuredUrl) {
    if (development) return "http://127.0.0.1:3000";
    throw new Error("Set VITE_API_URL to the API base URL before building for production.");
  }

  const url = URL.canParse(configuredUrl) ? new URL(configuredUrl) : undefined;
  if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error("VITE_API_URL must be an absolute HTTP(S) base URL without credentials, a query or fragment.");
  }

  if (url.protocol === "http:" && !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) {
    throw new Error("VITE_API_URL must use HTTPS, because the dashboard sends its read token to it.");
  }

  return configuredUrl.replace(/\/+$/, "");
}
