export interface HealthResponse {
  status: "ok";
  service: "heisenscope-api";
}

export type ReadinessResponse =
  | { status: "ready"; dependencies: { mongodb: "up" } }
  | { status: "not_ready"; dependencies: { mongodb: "down" | "unconfigured" } };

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
