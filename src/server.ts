import { z } from "zod";
import { createApp } from "./app.js";
import { JsonStore } from "./store.js";

const configSchema = z.object({
  JWT_SECRET: z.string().min(32),
  HOST: z.string().trim().min(1).default("127.0.0.1"),
  PORT: z
    .string()
    .regex(/^[0-9]+$/)
    .transform(Number)
    .pipe(z.int().min(1).max(65_535))
    .default(3000),
  DATA_FILE: z.string().trim().min(1).default("./data/todos.json"),
});

async function start(): Promise<void> {
  const result = configSchema.safeParse(process.env);
  if (!result.success) {
    const fields = result.error.issues.map((issue) =>
      issue.path.map(String).join("."),
    );
    throw new Error(`Invalid environment configuration (${fields.join(", ")})`);
  }

  const { JWT_SECRET, HOST, PORT, DATA_FILE } = result.data;
  const store = await JsonStore.open(DATA_FILE);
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
