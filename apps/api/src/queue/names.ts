export const QUEUE_NAME = "scoring";
/** Prefix of every Redis key and connection name. Deployments that share a Redis need different ones. */
export const QUEUE_PREFIX = "heisenscope";
/** Longest wait for one Redis command or connection. An upload must not wait longer for its announcement. */
export const MAX_DISPATCH_WAIT_MS = 2_000;
