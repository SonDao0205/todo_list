import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { z } from "zod";

const idSchema = z.number().int().positive();
const userSchema = z.strictObject({
  id: idSchema,
  name: z.string().min(1),
  email: z.email().transform((email) => email.toLowerCase()),
  passwordHash: z.string().min(1),
});
const todoFieldsSchema = z.strictObject({
  title: z.string().min(1),
  description: z.string(),
});
const todoSchema = todoFieldsSchema.extend({ id: idSchema });
const storedTodoSchema = todoSchema.extend({ userId: idSchema });
const databaseSchema = z
  .strictObject({
    users: z.array(userSchema),
    todos: z.array(storedTodoSchema),
    nextUserId: idSchema,
    nextTodoId: idSchema,
  })
  .refine(({ users, todos, nextUserId, nextTodoId }) => {
    const userIds = new Set(users.map((user) => user.id));
    const emails = new Set(users.map((user) => user.email));
    const todoIds = new Set(todos.map((todo) => todo.id));

    return (
      userIds.size === users.length &&
      emails.size === users.length &&
      todoIds.size === todos.length &&
      users.every((user) => user.id < nextUserId) &&
      todos.every((todo) => todo.id < nextTodoId && userIds.has(todo.userId))
    );
  });

export type User = z.infer<typeof userSchema>;
export type TodoFields = z.infer<typeof todoFieldsSchema>;
export type Todo = z.infer<typeof todoSchema>;
type StoredTodo = z.infer<typeof storedTodoSchema>;
type Database = z.infer<typeof databaseSchema>;
type OwnedTodoResult<T> = T | "forbidden" | undefined;
type ListOptions = {
  page: number;
  limit: number;
  search?: string | undefined;
  sortBy: "id" | "title";
  order: "asc" | "desc";
};
type ListResult = { data: Todo[]; page: number; limit: number; total: number };

function publicTodo({ id, title, description }: StoredTodo): Todo {
  return { id, title, description };
}

function findOwnedTodo(
  database: Database,
  userId: number,
  id: number,
): OwnedTodoResult<StoredTodo> {
  const todo = database.todos.find((item) => item.id === id);
  if (!todo) return undefined;
  return todo.userId === userId ? todo : "forbidden";
}

async function writeDatabase(
  filePath: string,
  database: Database,
): Promise<void> {
  const temporaryPath = `${filePath}.${randomUUID()}.tmp`;

  try {
    const json = `${JSON.stringify(database, null, 2)}\n`;
    await writeFile(temporaryPath, json, {
      mode: 0o600,
      flag: "wx",
      flush: true,
    });
    await rename(temporaryPath, filePath);
  } catch (error) {
    await rm(temporaryPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

function parseDatabase(json: string, filePath: string): Database {
  try {
    return databaseSchema.parse(JSON.parse(json));
  } catch {
    throw new Error(`Invalid JSON database at ${filePath}`);
  }
}

export class JsonStore {
  private pending: Promise<void> = Promise.resolve();

  private constructor(
    private readonly filePath: string,
    private database: Database,
  ) {}

  static async open(filePath: string): Promise<JsonStore> {
    const path = resolve(filePath);
    const json = await readFile(path, "utf8").catch((error: unknown) => {
      if (
        error instanceof Error &&
        "code" in error &&
        error.code === "ENOENT"
      ) {
        return undefined;
      }
      throw error;
    });

    if (json !== undefined) {
      return new JsonStore(path, parseDatabase(json, path));
    }

    const database: Database = {
      users: [],
      todos: [],
      nextUserId: 1,
      nextTodoId: 1,
    };
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await writeDatabase(path, database);
    return new JsonStore(path, database);
  }

  findUserByEmail(email: string): User | undefined {
    const normalizedEmail = email.toLowerCase();
    return this.copyUser(
      this.database.users.find((user) => user.email === normalizedEmail),
    );
  }

  findUserById(id: number): User | undefined {
    return this.copyUser(this.database.users.find((user) => user.id === id));
  }

  createUser({
    email,
    name,
    passwordHash,
  }: Omit<User, "id">): Promise<User | undefined> {
    return this.change<User | undefined>((database) => {
      const normalizedEmail = email.toLowerCase();
      if (database.users.some((user) => user.email === normalizedEmail)) {
        return { result: undefined };
      }
      if (database.nextUserId === Number.MAX_SAFE_INTEGER) {
        throw new Error("User ID counter exhausted");
      }

      const user = {
        id: database.nextUserId,
        name,
        email: normalizedEmail,
        passwordHash,
      };
      return {
        result: { ...user },
        next: {
          ...database,
          users: [...database.users, user],
          nextUserId: user.id + 1,
        },
      };
    });
  }

  createTodo(
    userId: number,
    { title, description }: TodoFields,
  ): Promise<Todo> {
    return this.change((database) => {
      if (!database.users.some((user) => user.id === userId)) {
        throw new Error("Todo owner does not exist");
      }
      if (database.nextTodoId === Number.MAX_SAFE_INTEGER) {
        throw new Error("Todo ID counter exhausted");
      }

      const todo = { id: database.nextTodoId, title, description, userId };
      return {
        result: publicTodo(todo),
        next: {
          ...database,
          todos: [...database.todos, todo],
          nextTodoId: todo.id + 1,
        },
      };
    });
  }

  getTodo(userId: number, id: number): OwnedTodoResult<Todo> {
    const todo = findOwnedTodo(this.database, userId, id);
    return todo && todo !== "forbidden" ? publicTodo(todo) : todo;
  }

  updateTodo(
    userId: number,
    id: number,
    { title, description }: TodoFields,
  ): Promise<OwnedTodoResult<Todo>> {
    return this.change<OwnedTodoResult<Todo>>((database) => {
      const current = findOwnedTodo(database, userId, id);
      if (!current || current === "forbidden") return { result: current };

      const updated = { id, title, description, userId };
      const todos = database.todos.map((todo) =>
        todo.id === id ? updated : todo,
      );
      return { result: publicTodo(updated), next: { ...database, todos } };
    });
  }

  deleteTodo(userId: number, id: number): Promise<OwnedTodoResult<true>> {
    return this.change<OwnedTodoResult<true>>((database) => {
      const current = findOwnedTodo(database, userId, id);
      if (!current || current === "forbidden") return { result: current };

      const todos = database.todos.filter((todo) => todo.id !== id);
      return { result: true, next: { ...database, todos } };
    });
  }

  listTodos(
    userId: number,
    { page, limit, search, sortBy, order }: ListOptions,
  ): ListResult {
    const query = search?.toLowerCase();
    const todos = this.database.todos.filter(
      (todo) =>
        todo.userId === userId &&
        (!query ||
          todo.title.toLowerCase().includes(query) ||
          todo.description.toLowerCase().includes(query)),
    );

    const direction = order === "asc" ? 1 : -1;
    if (sortBy === "title") {
      todos.sort(
        (a, b) => direction * a.title.localeCompare(b.title) || a.id - b.id,
      );
    } else {
      todos.sort((a, b) => direction * (a.id - b.id));
    }

    const offset = (page - 1) * limit;
    return {
      data: todos.slice(offset, offset + limit).map(publicTodo),
      page,
      limit,
      total: todos.length,
    };
  }

  private copyUser(user: User | undefined): User | undefined {
    return user && { ...user };
  }

  private change<T>(
    mutate: (database: Database) => { result: T; next?: Database },
  ): Promise<T> {
    const operation = this.pending.then(async () => {
      const { result, next } = mutate(this.database);
      if (next) {
        await writeDatabase(this.filePath, next);
        this.database = next;
      }
      return result;
    });

    // Let later writes continue if this write fails.
    this.pending = operation.then(
      () => undefined,
      () => undefined,
    );
    return operation;
  }
}
