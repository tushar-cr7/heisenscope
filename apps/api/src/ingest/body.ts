import type { Request } from "express";
import { promisify } from "node:util";
import { gunzip } from "node:zlib";
import { LIMITS } from "@heisenscope/shared/ingest";
import { IngestError } from "./errors.js";

const inflate = promisify(gunzip);

function readBytes(req: Request, timeoutMs: number): Promise<Buffer> {
  if (req.destroyed || req.aborted) return Promise.reject(new IngestError("INVALID_JSON"));
  if (req.readableEnded) return Promise.resolve(Buffer.alloc(0));

  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let length = 0;
    const timer = setTimeout(() => fail(new IngestError("BODY_TIMEOUT")), timeoutMs);

    function cleanup() {
      clearTimeout(timer);
      req.off("data", data);
      req.off("end", end);
      req.off("aborted", aborted);
      req.off("error", aborted);
      req.off("close", closed);
    }
    function fail(error: IngestError) {
      cleanup();
      req.once("error", () => {});
      req.pause();
      reject(error);
    }
    function data(chunk: Buffer) {
      length += chunk.length;
      if (length > LIMITS.bodyBytes) { fail(new IngestError("PAYLOAD_TOO_LARGE")); return; }
      chunks.push(chunk);
    }
    function end() {
      cleanup();
      resolve(Buffer.concat(chunks, length));
    }
    function aborted() { fail(new IngestError("INVALID_JSON")); }
    function closed() { if (!req.readableEnded) aborted(); }
    req.on("data", data);
    req.once("end", end);
    req.once("aborted", aborted);
    req.once("error", aborted);
    req.once("close", closed);
  });
}

export function bodyEncoding(req: Request): "identity" | "gzip" {
  const [mediaType, ...parameters] = (req.get("content-type") ?? "").split(";").map((value) => value.trim().toLowerCase());
  const charsets = parameters.filter((value) => /^charset\s*=/.test(value));
  const encoding = req.get("content-encoding")?.trim().toLowerCase() ?? "identity";
  if (mediaType !== "application/json" || charsets.length > 1 ||
    charsets.some((value) => !/^charset\s*=\s*(?:"utf-8"|utf-8)$/.test(value)) ||
    (encoding !== "identity" && encoding !== "gzip")) throw new IngestError("UNSUPPORTED_MEDIA_TYPE");
  return encoding;
}

export async function parseBody(req: Request, encoding: "identity" | "gzip", timeoutMs: number): Promise<unknown> {
  let bytes = await readBytes(req, timeoutMs);
  if (encoding === "gzip") {
    try {
      bytes = await inflate(bytes, { maxOutputLength: LIMITS.bodyBytes });
    } catch (error) {
      if (typeof error === "object" && error !== null && "code" in error && error.code === "ERR_BUFFER_TOO_LARGE") {
        throw new IngestError("PAYLOAD_TOO_LARGE");
      }
      throw new IngestError("INVALID_JSON");
    }
  }
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    const body: unknown = JSON.parse(text);
    if (body === null || typeof body !== "object") throw new Error("Expected JSON object or array.");
    return body;
  } catch {
    throw new IngestError("INVALID_JSON");
  }
}
