export interface HealthResponse {
  status: "ok";
  service: "heisenscope-api";
}

export interface ReadinessResponse {
  status: "ready" | "not_ready";
  dependencies: {
    mongodb: "up" | "down" | "unconfigured";
    /** Collections, validators and indexes. "conflict" needs a migration. */
    schema?: "ready" | "not_ready" | "conflict";
    /** Information only. Uploads are accepted without it and scored later. */
    queue?: "up" | "down" | "unconfigured";
  };
}

export function isHealthResponse(value: unknown): value is HealthResponse {
  return (
    typeof value === "object" &&
    value !== null &&
    "status" in value &&
    value.status === "ok" &&
    "service" in value &&
    value.service === "heisenscope-api"
  );
}
