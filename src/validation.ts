import { z } from "zod";

export interface FieldError {
  field: string;
  message: string;
}

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly errors?: FieldError[],
  ) {
    super(message);
  }
}

export function validate<T>(
  schema: z.ZodType<T>,
  input: unknown,
  location: string,
): T {
  const result = schema.safeParse(input);
  if (result.success) return result.data;

  const errors = result.error.issues.flatMap((issue) => {
    if (issue.code === "unrecognized_keys") {
      return issue.keys.map((key) => ({
        field: key,
        message: "Unknown field",
      }));
    }
    return [
      {
        field: issue.path.map(String).join(".") || location,
        message: issue.message,
      },
    ];
  });
  throw new HttpError(400, "Validation failed", errors);
}

const email = z.string().trim().toLowerCase().max(254).pipe(z.email());
const password = z.string().min(8).max(128);
const positiveInteger = z
  .string()
  .regex(/^[1-9][0-9]*$/)
  .transform(Number)
  .pipe(z.int());

export const registerBody = z.strictObject({
  name: z.string().trim().min(1).max(100),
  email,
  password,
});
export const loginBody = z.strictObject({
  email,
  password: z.string().min(1).max(128),
});

export const todoBody = z.strictObject({
  title: z.string().trim().min(1).max(200),
  description: z.string().trim().max(2000),
});

export const todoParams = z.object({ id: positiveInteger });
export const todoQuery = z.strictObject({
  page: positiveInteger.default(1),
  limit: positiveInteger.pipe(z.int().max(100)).default(10),
  search: z.string().trim().min(1).max(200).optional(),
  sortBy: z.enum(["id", "title"]).default("id"),
  order: z.enum(["asc", "desc"]).default("asc"),
});
