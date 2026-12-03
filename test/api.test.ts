import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rename, rm } from 'node:fs/promises';
import { createServer, request as httpRequest, type IncomingMessage, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Duplex, PassThrough } from 'node:stream';
import { test, type TestContext } from 'node:test';
import jwt from 'jsonwebtoken';
import { createApp } from '../src/app.js';
import { JsonStore } from '../src/store.js';

const password = 'demonstration-password';

type RequestOptions = { method?: string; headers?: HeadersInit; body?: string };

function httpSocket(readable: PassThrough, writable: PassThrough) {
  const socket = Duplex.from({ readable, writable });
  return Object.assign(socket, {
    remoteAddress: '127.0.0.1',
    setTimeout: () => socket,
    setNoDelay: () => socket,
    setKeepAlive: () => socket,
    destroySoon: () => socket.end(),
  });
}

// Restricted environments can exercise the real HTTP parsers over paired streams.
async function requestInProcess(server: Server, path: string, options: RequestOptions) {
  const headers = new Headers(options.headers);
  headers.set('connection', 'close');
  if (options.body !== undefined) headers.set('content-length', String(Buffer.byteLength(options.body)));

  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    const req = httpRequest({
      path,
      method: options.method,
      headers: Object.fromEntries(headers),
      signal: AbortSignal.timeout(10_000),
      createConnection() {
        const clientToServer = new PassThrough();
        const serverToClient = new PassThrough();
        server.emit('connection', httpSocket(clientToServer, serverToClient));
        return httpSocket(serverToClient, clientToServer);
      },
    }, resolve);
    req.once('error', reject);
    req.end(options.body);
  });

  const chunks: Buffer[] = [];
  for await (const chunk of response) chunks.push(chunk);
  const responseHeaders = new Headers();
  for (const [name, value] of Object.entries(response.headers)) {
    if (value !== undefined) responseHeaders.set(name, Array.isArray(value) ? value.join(', ') : value);
  }
  assert.ok(response.statusCode);
  return new Response(chunks.length ? Uint8Array.from(Buffer.concat(chunks)) : null, {
    status: response.statusCode,
    headers: responseHeaders,
  });
}

async function startApi(filePath: string, jwtSecret: string, errors: unknown[]) {
  const store = await JsonStore.open(filePath);
  const app = createApp(store, { jwtSecret, onError: (error) => errors.push(error) });
  const server = createServer(app);
  server.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
  } catch (error) {
    if (error instanceof Error && 'code' in error && (error.code === 'EPERM' || error.code === 'EACCES')) {
      return {
        request: (path: string, options: RequestOptions) => requestInProcess(server, path, options),
        close: async () => {},
      };
    }
    throw error;
  }
  const address = server.address();
  assert.ok(address && typeof address !== 'string');

  return {
    request: (path: string, options: RequestOptions) =>
      fetch(`http://127.0.0.1:${address.port}${path}`, { signal: AbortSignal.timeout(10_000), ...options }),
    close: () => new Promise<void>((resolve, reject) => {
      server.close((error) => {
        if (error) reject(error);
        else resolve();
      });
    }),
  };
}

async function createFixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'todo-api-'));
  const filePath = join(directory, 'db.json');
  const jwtSecret = randomBytes(32).toString('hex');
  const errors: unknown[] = [];
  let api = await startApi(filePath, jwtSecret, errors);
  t.after(async () => {
    try {
      await api.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  async function request(path: string, options: RequestOptions = {}) {
    return api.request(path, options);
  }

  async function send(path: string, body: unknown, token?: string, method = 'POST') {
    const headers = new Headers({ 'content-type': 'application/json' });
    if (token) headers.set('authorization', `Bearer ${token}`);
    return request(path, { method, headers, body: JSON.stringify(body) });
  }

  async function register(email: string) {
    return readToken(await send('/register', { name: 'Test User', email, password }), 201);
  }

  return {
    filePath,
    jwtSecret,
    errors,
    request,
    send,
    register,
    async restart() {
      await api.close();
      api = await startApi(filePath, jwtSecret, errors);
    },
  };
}

async function readToken(response: Response, status: number) {
  assert.equal(response.status, status);
  const body: unknown = await response.json();
  assert.ok(body && typeof body === 'object' && 'token' in body);
  assert.deepEqual(Object.keys(body), ['token']);
  assert.ok(typeof body.token === 'string' && body.token.length > 0);
  return body.token;
}

async function expectJson(response: Response, status: number, body: unknown) {
  assert.equal(response.status, status);
  assert.deepEqual(await response.json(), body);
}

async function expectFieldError(response: Response, field: string) {
  assert.equal(response.status, 400);
  const body: unknown = await response.json();
  assert.ok(body && typeof body === 'object' && 'message' in body && 'errors' in body);
  assert.equal(body.message, 'Validation failed');
  assert.ok(Array.isArray(body.errors));
  assert.ok(body.errors.some((error: unknown) => error && typeof error === 'object' &&
    'field' in error && error.field === field && 'message' in error && typeof error.message === 'string'));
}

test('validates request bodies, URL parameters, and pagination before modifying data', async (t) => {
  const { register, request, send } = await createFixture(t);
  await expectFieldError(await send('/register', { name: 'Test User', password }), 'email');
  await expectFieldError(await send('/login', { email: 'not-an-email', password }), 'email');

  const token = await register('validation@example.test');
  const headers = { authorization: `Bearer ${token}` };
  await expectFieldError(await send('/todos', { description: 'No title' }, token), 'title');
  await expectFieldError(await send('/todos', { title: 'Missing description' }, token), 'description');
  await expectFieldError(await send('/todos/1', { description: 'No title' }, token, 'PUT'), 'title');
  await expectFieldError(await request('/todos/0', { headers }), 'id');
  await expectFieldError(await request('/todos?page=0', { headers }), 'page');
  await expectFieldError(await request('/todos?page=1&page=2', { headers }), 'page');
  await expectFieldError(await request('/todos?limit=101', { headers }), 'limit');

  const malformed = await request('/todos', {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json' },
    body: '{"title":',
  });
  assert.equal(malformed.status, 400);
  assert.match(malformed.headers.get('content-type') ?? '', /^application\/json\b/);
  await expectJson(await request('/todos', { headers }), 200, { data: [], page: 1, limit: 10, total: 0 });
});

test('registers and logs in with normalized email, and persists only a salted password hash', async (t) => {
  const { filePath, register, request, restart, send } = await createFixture(t);
  const firstToken = await register('  ALICE@Example.test  ');
  assert.equal((await send('/register', { name: 'Duplicate', email: 'alice@example.test', password })).status, 409);
  await register('bob@example.test');

  await expectJson(await send('/login', { email: 'alice@example.test', password: 'wrong-password' }), 401,
    { message: 'Unauthorized' });
  await expectJson(await send('/login', { email: 'missing@example.test', password }), 401,
    { message: 'Unauthorized' });

  const rawData = await readFile(filePath, 'utf8');
  const { users } = JSON.parse(rawData);
  assert.equal(users.length, 2);
  assert.equal(users[0].email, 'alice@example.test');
  assert.match(users[0].passwordHash, /^scrypt\$/);
  assert.match(users[1].passwordHash, /^scrypt\$/);
  assert.notEqual(users[0].passwordHash, users[1].passwordHash);
  assert.equal(Object.hasOwn(users[0], 'password'), false);
  assert.equal(rawData.includes(password), false);

  const todo = { id: 1, title: 'Persistent todo', description: 'Saved before restart' };
  await expectJson(await send('/todos', { title: todo.title, description: todo.description }, firstToken), 201, todo);
  await restart();
  const token = await readToken(await send('/login', { email: ' Alice@EXAMPLE.test ', password }), 200);
  await expectJson(await request('/todos/1', { headers: { authorization: `Bearer ${token}` } }), 200, todo);
});

test('protects every todo operation and lets the owner create, read, update, and delete', async (t) => {
  const { register, request, send } = await createFixture(t);
  const payload = { title: 'Buy groceries', description: 'Milk, eggs, and bread' };
  const unauthorized = { message: 'Unauthorized' };
  await expectJson(await request('/todos'), 401, unauthorized);
  await expectJson(await request('/todos/1'), 401, unauthorized);
  await expectJson(await send('/todos', payload), 401, unauthorized);
  await expectJson(await send('/todos/1', payload, undefined, 'PUT'), 401, unauthorized);
  await expectJson(await request('/todos/1', { method: 'DELETE' }), 401, unauthorized);
  await expectJson(await request('/todos', { headers: { authorization: 'Bearer invalid' } }), 401, unauthorized);

  const owner = await register('owner@example.test');
  const other = await register('other@example.test');
  const ownHeaders = { authorization: `Bearer ${owner}` };
  const otherHeaders = { authorization: `Bearer ${other}` };
  const todo = { id: 1, ...payload };
  await expectJson(await send('/todos', payload, owner), 201, todo);
  await expectJson(await request('/todos/1', { headers: { authorization: owner } }), 200, todo);
  await expectJson(await request('/todos', { headers: otherHeaders }), 200, { data: [], page: 1, limit: 10, total: 0 });
  await expectJson(await request('/todos/1', { headers: otherHeaders }), 403, { message: 'Forbidden' });
  await expectJson(await send('/todos/1', payload, other, 'PUT'), 403, { message: 'Forbidden' });
  await expectJson(await request('/todos/1', { headers: otherHeaders, method: 'DELETE' }), 403, { message: 'Forbidden' });
  await expectJson(await request('/todos/1', { headers: ownHeaders }), 200, todo);

  const updated = { title: 'Buy groceries today', description: 'Add cheese' };
  await expectJson(await send('/todos/1', updated, owner, 'PUT'), 200, { id: 1, ...updated });
  const removed = await request('/todos/1', { headers: ownHeaders, method: 'DELETE' });
  assert.equal(removed.status, 204);
  assert.equal(await removed.text(), '');
  await expectJson(await request('/todos/1', { headers: ownHeaders }), 404, { message: 'Not Found' });
  await expectJson(await send('/todos/1', updated, owner, 'PUT'), 404, { message: 'Not Found' });
  await expectJson(await request('/todos/1', { headers: ownHeaders, method: 'DELETE' }), 404, { message: 'Not Found' });
});

test('rejects an expired token even when its signature and owner are valid', async (t) => {
  const { jwtSecret, register, request } = await createFixture(t);
  const valid = await register('session@example.test');
  const expired = jwt.sign({}, jwtSecret, {
    algorithm: 'HS256', issuer: 'todo-list-api', subject: '1', expiresIn: -1,
  });
  await expectJson(await request('/todos', { headers: { authorization: `Bearer ${expired}` } }), 401,
    { message: 'Unauthorized' });
  await expectJson(await request('/todos', { headers: { authorization: `Bearer ${valid}` } }), 200,
    { data: [], page: 1, limit: 10, total: 0 });
});

test('shares the authentication rate limit across registration and login for one client', async (t) => {
  const { register, request } = await createFixture(t);
  const token = await register('rate-limit@example.test');

  function authRequest(path: string, spoofedIp: number) {
    return request(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': `192.0.2.${spoofedIp}` },
      body: '{}',
    });
  }

  for (let attempt = 1; attempt < 20; attempt++) {
    const path = attempt % 2 === 0 ? '/register' : '/login';
    await expectFieldError(await authRequest(path, attempt), 'email');
  }
  for (const path of ['/register', '/login']) {
    const blocked = await authRequest(path, 99);
    const retryAfter = Number(blocked.headers.get('retry-after'));
    assert.ok(Number.isInteger(retryAfter) && retryAfter >= 1 && retryAfter <= 60);
    await expectJson(blocked, 429, { message: 'Too many requests' });
  }
  await expectJson(await request('/todos', { headers: { authorization: `Bearer ${token}` } }), 200,
    { data: [], page: 1, limit: 10, total: 0 });
});

test('filters the owner’s list before paginating and accepts an explicit sort order', async (t) => {
  const { register, request, send } = await createFixture(t);
  const owner = await register('list-owner@example.test');
  const other = await register('list-other@example.test');
  const headers = { authorization: `Bearer ${owner}` };
  const todos = Array.from({ length: 12 }, (_, index) => {
    const id = index + 1;
    const titleNumber = id % 2 === 0 ? 13 - id / 2 : (id + 1) / 2;
    return {
      id,
      title: `Task ${String(titleNumber).padStart(2, '0')}`,
      description: id % 2 === 0 ? 'Weekly Report' : 'Personal',
    };
  });

  for (const { id, title, description } of todos) {
    await expectJson(await send('/todos', { title, description }, owner), 201, { id, title, description });
  }
  const othersTodo = { title: 'Task 99', description: 'Weekly Report' };
  await expectJson(await send('/todos', othersTodo, other), 201, { id: 13, ...othersTodo });

  await expectJson(await request('/todos?page=2&limit=10', { headers }), 200,
    { data: todos.slice(10), page: 2, limit: 10, total: 12 });
  const matching = todos.filter((todo) => todo.id % 2 === 0).sort((left, right) => right.title.localeCompare(left.title));
  await expectJson(await request('/todos?search=REPORT&sortBy=title&order=desc&page=2&limit=2', { headers }), 200,
    { data: matching.slice(2, 4), page: 2, limit: 2, total: 6 });
  await expectJson(await request('/todos?search=tAsK%2001', { headers }), 200,
    { data: todos.slice(0, 1), page: 1, limit: 10, total: 1 });
  await expectJson(await request('/todos?page=3&limit=10', { headers }), 200,
    { data: [], page: 3, limit: 10, total: 12 });
});

test('serializes simultaneous writes and enforces email uniqueness under concurrency', async (t) => {
  const { register, request, restart, send } = await createFixture(t);
  const account = { name: 'Test User', email: 'concurrency@example.test', password };
  const registrations = await Promise.all([
    send('/register', account),
    send('/register', account),
  ]);
  assert.deepEqual(registrations.map(({ status }) => status).sort(), [201, 409]);
  const owner = await register('concurrent-writes@example.test');
  const payloads = Array.from({ length: 8 }, (_, index) => ({ title: `Task ${index}`, description: '' }));
  const responses = await Promise.all(payloads.map((payload) => send('/todos', payload, owner)));
  const todos = await Promise.all(responses.map(async (response) => {
    assert.equal(response.status, 201);
    return response.json();
  }));
  todos.sort((left, right) => left.id - right.id);
  assert.deepEqual(todos.map(({ id }) => id), [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.deepEqual(todos.map(({ title }) => title).sort(), payloads.map(({ title }) => title));
  await restart();
  await expectJson(await request('/todos', { headers: { authorization: `Bearer ${owner}` } }), 200,
    { data: todos, page: 1, limit: 10, total: 8 });
});

test('returns 500 on an async write failure, preserves state, and accepts subsequent writes', async (t) => {
  const { errors, filePath, register, request, send } = await createFixture(t);
  const token = await register('recovery@example.test');
  const headers = { authorization: `Bearer ${token}` };
  const backup = `${filePath}.backup`;
  const payload = { title: 'Save after recovery', description: 'This write is retried' };

  await rename(filePath, backup);
  try {
    await mkdir(filePath);
    await expectJson(await send('/todos', payload, token), 500, { message: 'Internal server error' });
    assert.equal(errors.length, 1);
    await expectJson(await request('/todos', { headers }), 200, { data: [], page: 1, limit: 10, total: 0 });
  } finally {
    await rm(filePath, { recursive: true, force: true });
    await rename(backup, filePath);
  }

  await expectJson(await send('/todos', payload, token), 201, { id: 1, ...payload });
  await expectJson(await request('/todos/1', { headers }), 200, { id: 1, ...payload });
});
