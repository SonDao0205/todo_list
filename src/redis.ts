import { Redis } from "ioredis";

/**
 * The cache is optional, so an unreachable or stalled Redis must fail fast.
 * The ioredis defaults retry each command 20 times, which stalls requests.
 */
export function createCacheClient(url: string): Redis {
  const redis = new Redis(url, { maxRetriesPerRequest: 1, commandTimeout: 300 });
  // Command failures are reported by the caller; this only silences reconnect noise.
  redis.on("error", () => {});
  return redis;
}
