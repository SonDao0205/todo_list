import express, { Router } from "express";
import type {
  ErrorRequestHandler,
  Request,
  RequestHandler,
  Response,
} from "express";
import {
  authenticate,
  hashPassword,
  signToken,
  verifyPassword,
} from "./auth.js";
import type { TodoStore } from "./store.js";
import {
  HttpError,
  loginBody,
  registerBody,
  todoBody,
  todoParams,
  todoQuery,
  validate,
} from "./validation.js";

interface AppOptions {
  jwtSecret: string;
  onError?: (error: unknown) => void;
}

type AuthLocals = { userId: number };
type AuthResponse = Response<unknown, AuthLocals>;

const jsonBody = express.json({ limit: "32kb", inflate: false });

export function createApp(
  store: TodoStore,
  { jwtSecret, onError = logError }: AppOptions,
) {
  const app = express();
  app.disable("x-powered-by");
  app.use((_req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
  });

  const authRateLimit = createAuthRateLimit();
  app.post("/register", authRateLimit, jsonBody, async (req, res) => {
    const { name, email, password } = validate(
      registerBody,
      req.body ?? {},
      "body",
    );
    if (await store.findUserByEmail(email))
      throw new HttpError(409, "Email already registered");

    const passwordHash = await hashPassword(password);
    const user = await store.createUser({ name, email, passwordHash });
    if (!user) throw new HttpError(409, "Email already registered");

    res.status(201).json({ token: signToken(user.id, jwtSecret) });
  });

  app.post("/login", authRateLimit, jsonBody, async (req, res) => {
    const { email, password } = validate(loginBody, req.body ?? {}, "body");
    const user = await store.findUserByEmail(email);
    const correctPassword = await verifyPassword(password, user?.passwordHash);
    if (!user || !correctPassword) throw new HttpError(401, "Unauthorized");

    res.json({ token: signToken(user.id, jwtSecret) });
  });

  const todos = Router();
  todos.use(async (req, res: AuthResponse, next) => {
    const userId = authenticate(req.get("Authorization"), jwtSecret);
    if (userId === undefined || !(await store.findUserById(userId))) {
      res.set("WWW-Authenticate", "Bearer");
      throw new HttpError(401, "Unauthorized");
    }
    res.locals.userId = userId;
    next();
  });

  todos.post("/", jsonBody, async (req: Request, res: AuthResponse) => {
    const fields = validate(todoBody, req.body ?? {}, "body");
    const todo = await store.createTodo(res.locals.userId, fields);
    res.location(`/todos/${todo.id}`).status(201).json(todo);
  });

  todos.get("/", async (req, res: AuthResponse) => {
    const query = validate(todoQuery, req.query, "query");
    res.json(await store.listTodos(res.locals.userId, query));
  });

  todos.get("/:id", async (req, res: AuthResponse) => {
    const { id } = validate(todoParams, req.params, "params");
    res.json(requireTodo(await store.getTodo(res.locals.userId, id)));
  });

  todos.put("/:id", jsonBody, async (req: Request, res: AuthResponse) => {
    const { id } = validate(todoParams, req.params, "params");
    const fields = validate(todoBody, req.body ?? {}, "body");
    res.json(
      requireTodo(await store.updateTodo(res.locals.userId, id, fields)),
    );
  });

  todos.delete("/:id", async (req, res: AuthResponse) => {
    const { id } = validate(todoParams, req.params, "params");
    requireTodo(await store.deleteTodo(res.locals.userId, id));
    res.status(204).end();
  });

  app.use("/todos", todos);
  app.use((_req, _res, next) => next(new HttpError(404, "Not Found")));

  const handleError: ErrorRequestHandler = (
    error: unknown,
    _req,
    res,
    next,
  ) => {
    if (res.headersSent) return next(error);

    const httpError =
      error instanceof HttpError ? error : parseRequestError(error);
    if (httpError) {
      res
        .status(httpError.status)
        .json({ message: httpError.message, errors: httpError.errors });
      return;
    }

    onError(error);
    res.status(500).json({ message: "Internal server error" });
  };
  app.use(handleError);
  return app;
}

function requireTodo<T>(result: T | "forbidden" | undefined): T {
  if (result === undefined) throw new HttpError(404, "Not Found");
  if (result === "forbidden") throw new HttpError(403, "Forbidden");
  return result;
}

function parseRequestError(error: unknown): HttpError | undefined {
  if (error instanceof URIError) {
    return new HttpError(400, "Validation failed", [
      { field: "id", message: "Invalid URL encoding" },
    ]);
  }

  if (typeof error !== "object" || error === null || !("type" in error)) return;
  switch (error.type) {
    case "entity.parse.failed":
    case "request.aborted":
    case "request.size.invalid":
      return new HttpError(400, "Validation failed", [
        { field: "body", message: "Invalid JSON body" },
      ]);
    case "entity.too.large":
      return new HttpError(413, "Request body too large");
    case "charset.unsupported":
    case "encoding.unsupported":
      return new HttpError(415, "Unsupported request encoding");
  }
}

function logError(error: unknown): void {
  console.error(
    "Unhandled request error",
    error instanceof Error ? error.message : "Unknown error",
  );
}

function createAuthRateLimit(): RequestHandler {
  const limit = 20;
  const windowMs = 60_000;
  let resetAt = Date.now() + windowMs;
  const counts = new Map<string, number>();

  return (req, res, next) => {
    const now = Date.now();
    if (now >= resetAt) {
      counts.clear();
      resetAt = now + windowMs;
    }

    const key = req.ip ?? "unknown";
    const count = counts.get(key) ?? 0;
    if (count >= limit) {
      res.set("Retry-After", String(Math.ceil((resetAt - now) / 1000)));
      throw new HttpError(429, "Too many requests");
    }

    counts.set(key, count + 1);
    next();
  };
}
