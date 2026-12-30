const escape = String.fromCharCode(27);
const bell = String.fromCharCode(7);
const ansiOsc = new RegExp(escape + "\\][^" + bell + escape + "]*(?:" + bell + "|" + escape + "\\\\|$)", "g");
const ansiCsi = new RegExp("(?:" + escape + "\\[|\\[)[0-9;?]{0,32}[mGKHFJABCDsu]", "g");

export function sanitizeFailure(value: string, clipped = false): string {
  // A streaming capture can cut through an unrecognized token. Drop the
  // unfinished last word before redaction, then truncate the sanitized text.
  let end = value.length;
  if (clipped) {
    while (end > 0 && /\S/u.test(value.charAt(end - 1))) end--;
  }
  const safe = value.slice(0, end);
  return safe
    .replace(ansiOsc, "")
    .replace(ansiCsi, "")
    .replace(/[\p{Cc}\p{Cs}]/gu, (char) => char === "\n" || char === "\t" ? char : "")
    .replace(/-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]{0,40}PRIVATE KEY-----|$)/g, "[redacted]")
    .replace(/mongodb(?:\+srv)?:\/\/[^\s<>"']+/gi, "[redacted]")
    .replace(/\b[a-z][a-z0-9+.-]{0,20}:\/\/[^\s/<>@]+@[^\s<>"']+/gi, "[redacted]")
    .replace(/https:\/\/hooks\.slack\.com\/services\/[^\s<>"']+/gi, "[redacted]")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [redacted]")
    .replace(/\bBasic\s+[A-Za-z0-9+/=_-]+/gi, "Basic [redacted]")
    .replace(/\b(?:gh[pousr]_|github_pat_|AKIA|ASIA|AIza|sk-|gsk_|hsc_|npm_|(?:sk|rk|pk)_(?:live|test)_|whsec_|xox[abcdprs]-|xapp-)[A-Za-z0-9_-]{12,}/g, "[redacted]")
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, "[redacted]")
    .replace(/(\b(?:(?:[A-Za-z0-9_-]{1,80}[_-])?(?:password|passwd|pwd)|pgpassword|(?:aws[_-]?)?secret[_-]?access[_-]?key|(?:aws[_-]?)?session[_-]?token|_?authToken|_auth|client[_-]?secret)\b["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\\r\n])*(?:"|$)|'(?:\\.|[^'\\\r\n])*(?:'|$)|[^\s,;\]}]+)/gim, "$1[redacted]")
    .replace(/[A-Za-z0-9._%+-]{1,128}@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,63}\b/g, "[redacted]")
    .replace(/(?:file:\/\/\/|[A-Za-z]:[\\/]|\\\\)[^\r\n<>"'()]+/gi, "[path]")
    .replace(/(^|[\s"'(=])\/[^\s\r\n<>"'():]+/gm, "$1[path]")
    .trim();
}

export function truncateUtf8(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value, "utf8") <= maxBytes) return value;
  let bytes = 0;
  let end = 0;
  for (const char of value) {
    const size = Buffer.byteLength(char, "utf8");
    if (bytes + size > maxBytes) break;
    bytes += size;
    end += char.length;
  }
  return value.slice(0, end);
}
