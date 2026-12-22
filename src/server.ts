import { z } from "zod";
import { createApp } from "./app.js";
import { createDatabase } from "./db/client.js";
import { createCacheClient } from "./redis.js";
import { DEFAULT_CACHE_TTL_SECONDS, TodoStore } from "./store.js";

const configSchema = z.object({
  JWT_SECRET: z.string().min(32),
  HOST: z.string().trim().min(1).default("127.0.0.1"),
  PORT: z
    .string()
    .regex(/^[0-9]+$/)
    .transform(Number)
    .pipe(z.int().min(1).max(65_535))
    .default(3000),
  DATABASE_URL: z.string().trim().min(1),
  REDIS_URL: z.string().trim().min(1).optional(),
  CACHE_TTL_SECONDS: z
    .string()
    .regex(/^[1-9][0-9]*$/)
    .transform(Number)
    .default(DEFAULT_CACHE_TTL_SECONDS),
});

async function start(): Promise<void> {
  const result = configSchema.safeParse(process.env);
  if (!result.success) {
    const fields = result.error.issues.map((issue) =>
      issue.path.map(String).join("."),
    );
    throw new Error(`Invalid environment configuration (${fields.join(", ")})`);
  }

  const { JWT_SECRET, HOST, PORT, DATABASE_URL, REDIS_URL, CACHE_TTL_SECONDS } =
    result.data;
  const { db } = createDatabase(DATABASE_URL);
  const redis = REDIS_URL ? createCacheClient(REDIS_URL) : undefined;
  const store = new TodoStore(db, {
    redis,
    cacheTtlSeconds: CACHE_TTL_SECONDS,
  });
  const server = createApp(store, { jwtSecret: JWT_SECRET }).listen(
    PORT,
    HOST,
    () => {
      console.log(`Todo API listening on ${HOST}:${PORT}`);
    },
  );
  server.on("error", (error) => {
    console.error("Could not listen", error.message);
    process.exitCode = 1;
  });
}

start().catch((error: unknown) => {
  console.error(
    "Could not start Todo API",
    error instanceof Error ? error.message : "Unknown error",
  );
  process.exitCode = 1;
});
