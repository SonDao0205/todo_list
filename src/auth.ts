import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import jwt from "jsonwebtoken";

const keyLength = 32;
const scryptOptions = { N: 2 ** 15, r: 8, p: 3, maxmem: 64 * 1024 * 1024 };
const dummySalt = randomBytes(16);
const dummyKey = randomBytes(keyLength);
const issuer = "todo-list-api";

function deriveKey(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, keyLength, scryptOptions, (error, key) => {
      if (error) reject(error);
      else resolve(key);
    });
  });
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await deriveKey(password, salt);
  return `scrypt$${salt.toString("hex")}$${key.toString("hex")}`;
}

export async function verifyPassword(
  password: string,
  passwordHash?: string,
): Promise<boolean> {
  const [, saltHex, keyHex] = passwordHash?.split("$") ?? [];
  const salt = saltHex ? Buffer.from(saltHex, "hex") : dummySalt;
  const expected = keyHex ? Buffer.from(keyHex, "hex") : dummyKey;
  const actual = await deriveKey(password, salt);
  const matches =
    expected.length === actual.length && timingSafeEqual(actual, expected);
  return passwordHash !== undefined && matches;
}

export function signToken(userId: number, secret: string): string {
  return jwt.sign({}, secret, {
    algorithm: "HS256",
    expiresIn: "1h",
    issuer,
    subject: String(userId),
  });
}

export function authenticate(
  authorization: string | undefined,
  secret: string,
): number | undefined {
  if (!authorization) return;

  const token = authorization.trim().replace(/^Bearer\s+/i, "");
  try {
    const claims = jwt.verify(token, secret, {
      algorithms: ["HS256"],
      issuer,
      maxAge: "1h",
    });
    if (
      typeof claims !== "object" ||
      typeof claims.exp !== "number" ||
      !claims.sub
    )
      return;

    const userId = Number(claims.sub);
    if (
      Number.isSafeInteger(userId) &&
      userId > 0 &&
      String(userId) === claims.sub
    )
      return userId;
  } catch (error) {
    if (!(error instanceof jwt.JsonWebTokenError)) throw error;
  }
}
