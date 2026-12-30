export const MAX_IDENTITY_CHARS = 4096;

// The repository root is virtual. No filesystem APIs or host-specific path rules.
export function resolveRepositoryPath(path: string, prefix = "", directory = false): string | undefined {
  const parts: string[] = [];
  for (const value of [prefix, path]) {
    if (value.length > MAX_IDENTITY_CHARS || /[\p{Cc}\p{Cs}:]/u.test(value)) return undefined;
    const portable = value.replaceAll("\\", "/");
    if (portable.startsWith("/")) return undefined;
    for (const part of portable.split("/")) {
      if (part === "" || part === ".") continue;
      if (part === "..") {
        if (parts.length === 0) return undefined;
        parts.pop();
      } else {
        parts.push(part.normalize("NFC"));
      }
    }
  }
  const normalized = parts.join("/");
  if (!directory && (!path.trim() || /(?:^|\/)(?:\.|\.\.)?$/.test(path.replaceAll("\\", "/")) || !normalized)) return undefined;
  return normalized.length <= MAX_IDENTITY_CHARS ? normalized : undefined;
}
