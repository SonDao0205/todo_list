import { and, asc, count, desc, eq, or, sql } from "drizzle-orm";
import type { Redis } from "ioredis";
import { z } from "zod";
import type { Database } from "./db/client.js";
import { todoEvents, todos, users } from "./db/schema.js";

export type User = typeof users.$inferSelect;
export type NewUser = Pick<User, "name" | "email" | "passwordHash">;
export type TodoFields = { title: string; description: string };
export type Todo = TodoFields & { id: number };
type OwnedTodoResult<T> = T | "forbidden" | undefined;
type ListOptions = {
  page: number;
  limit: number;
  search?: string | undefined;
  sortBy: "id" | "title";
  order: "asc" | "desc";
};
type ListResult = { data: Todo[]; page: number; limit: number; total: number };

export const DEFAULT_CACHE_TTL_SECONDS = 60;

const cachedTodoSchema = z.object({
  id: z.number(),
  userId: z.number(),
  title: z.string(),
  description: z.string(),
});
type CachedTodo = z.infer<typeof cachedTodoSchema>;

function publicTodo({ id, title, description }: CachedTodo): Todo {
  return { id, title, description };
}

function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, (character) => `\\${character}`);
}

export interface TodoStoreOptions {
  redis?: Redis | undefined;
  cacheTtlSeconds?: number | undefined;
  onCacheError?: ((error: unknown) => void) | undefined;
}

export class TodoStore {
  private readonly redis: Redis | undefined;
  private readonly cacheTtlSeconds: number;
  private readonly onCacheError: (error: unknown) => void;

  constructor(
    private readonly db: Database,
    options: TodoStoreOptions = {},
  ) {
    this.redis = options.redis;
    this.cacheTtlSeconds = options.cacheTtlSeconds ?? DEFAULT_CACHE_TTL_SECONDS;
    this.onCacheError =
      options.onCacheError ??
      ((error) =>
        console.error(
          "Cache error",
          error instanceof Error ? error.message : "Unknown error",
        ));
  }

  static cacheKey(todoId: number): string {
    return `todo:${todoId}`;
  }

  async findUserByEmail(email: string): Promise<User | undefined> {
    const [user] = await this.db
      .select()
      .from(users)
      .where(eq(users.email, email.toLowerCase()));
    return user;
  }

  async findUserById(id: number): Promise<User | undefined> {
    const [user] = await this.db.select().from(users).where(eq(users.id, id));
    return user;
  }

  /** Returns undefined when the email is already registered. */
  async createUser({
    email,
    name,
    passwordHash,
  }: NewUser): Promise<User | undefined> {
    const [user] = await this.db
      .insert(users)
      .values({ name, email: email.toLowerCase(), passwordHash })
      .onConflictDoNothing({ target: users.email })
      .returning();
    return user;
  }

  /** Inserts the todo and its audit event in one transaction. */
  async createTodo(
    userId: number,
    { title, description }: TodoFields,
  ): Promise<Todo> {
    return this.db.transaction(async (tx) => {
      const [todo] = await tx
        .insert(todos)
        .values({ userId, title, description })
        .returning();
      if (!todo) throw new Error("Todo insert returned no row");

      await tx
        .insert(todoEvents)
        .values({ userId, todoId: todo.id, action: "created" });
      return publicTodo(todo);
    });
  }

  async getTodo(userId: number, id: number): Promise<OwnedTodoResult<Todo>> {
    const todo = await this.loadTodo(id);
    if (!todo) return undefined;
    return todo.userId === userId ? publicTodo(todo) : "forbidden";
  }

  async updateTodo(
    userId: number,
    id: number,
    { title, description }: TodoFields,
  ): Promise<OwnedTodoResult<Todo>> {
    const result = await this.db.transaction(async (tx) => {
      const [current] = await tx
        .select({ userId: todos.userId })
        .from(todos)
        .where(eq(todos.id, id))
        .for("update");
      if (!current) return undefined;
      if (current.userId !== userId) return "forbidden" as const;

      const [updated] = await tx
        .update(todos)
        .set({ title, description })
        .where(eq(todos.id, id))
        .returning();
      if (!updated) throw new Error("Todo update returned no row");

      await tx
        .insert(todoEvents)
        .values({ userId, todoId: id, action: "updated" });
      return publicTodo(updated);
    });
    await this.evict(id);
    return result;
  }

  async deleteTodo(userId: number, id: number): Promise<OwnedTodoResult<true>> {
    const result = await this.db.transaction(async (tx) => {
      const [current] = await tx
        .select({ userId: todos.userId })
        .from(todos)
        .where(eq(todos.id, id))
        .for("update");
      if (!current) return undefined;
      if (current.userId !== userId) return "forbidden" as const;

      await tx.delete(todos).where(eq(todos.id, id));
      await tx
        .insert(todoEvents)
        .values({ userId, todoId: id, action: "deleted" });
      return true as const;
    });
    await this.evict(id);
    return result;
  }

  async listTodos(
    userId: number,
    { page, limit, search, sortBy, order }: ListOptions,
  ): Promise<ListResult> {
    const pattern = search ? `%${escapeLikePattern(search)}%` : undefined;
    const where = and(
      eq(todos.userId, userId),
      pattern
        ? or(
            sql`${todos.title} ilike ${pattern}`,
            sql`${todos.description} ilike ${pattern}`,
          )
        : undefined,
    );

    const direction = order === "asc" ? asc : desc;
    const orderBy =
      sortBy === "title"
        ? [direction(todos.title), asc(todos.id)]
        : [direction(todos.id)];

    const [rows, [totals]] = await Promise.all([
      this.db
        .select()
        .from(todos)
        .where(where)
        .orderBy(...orderBy)
        .limit(limit)
        .offset((page - 1) * limit),
      this.db.select({ total: count() }).from(todos).where(where),
    ]);
    return { data: rows.map(publicTodo), page, limit, total: totals?.total ?? 0 };
  }

  private async loadTodo(id: number): Promise<CachedTodo | undefined> {
    const key = TodoStore.cacheKey(id);
    const cached = await this.readCache(key);
    if (cached) return cached;

    const [todo] = await this.db.select().from(todos).where(eq(todos.id, id));
    if (todo) await this.writeCache(key, todo);
    return todo;
  }

  private async readCache(key: string): Promise<CachedTodo | undefined> {
    if (!this.redis) return undefined;
    try {
      const json = await this.redis.get(key);
      if (json === null) return undefined;
      return cachedTodoSchema.parse(JSON.parse(json));
    } catch (error) {
      this.onCacheError(error);
      return undefined;
    }
  }

  private async writeCache(key: string, todo: CachedTodo): Promise<void> {
    if (!this.redis) return;
    const { id, userId, title, description } = todo;
    try {
      await this.redis.set(
        key,
        JSON.stringify({ id, userId, title, description }),
        "EX",
        this.cacheTtlSeconds,
      );
    } catch (error) {
      this.onCacheError(error);
    }
  }

  private async evict(id: number): Promise<void> {
    if (!this.redis) return;
    try {
      await this.redis.del(TodoStore.cacheKey(id));
    } catch (error) {
      this.onCacheError(error);
    }
  }
}

