import { createPool } from 'mysql2/promise';
import { createNativeDatabaseManager } from './managed-native.js';
import { loadManagedBindings, managedDatabasesEnabled, managedPostgresEnabled, managedMysql84Enabled } from './managed-bindings.js';
import { createManagedBindingCache } from './managed-binding-cache.js';
import { timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { readHertzBeatBindings } from './bindings.js';
import { createNativeHertzBeatReader, InvalidHertzBeatRead } from './native-reader.js';
import { credential, readOrigin } from './transport.js';

const sourceId = process.env.SLIDE_HERTZBEAT_SOURCE_ID;
const origin = readOrigin(process.env.HERTZBEAT_READER_UPSTREAM_ORIGIN);
const token = credential(process.env, 'HERTZBEAT_READER_UPSTREAM_TOKEN');
const serviceToken = credential(process.env, 'SLIDE_HERTZBEAT_READ_TOKEN');
const host = process.env.HERTZBEAT_READER_HOST || '127.0.0.1';
const port = Number(process.env.HERTZBEAT_READER_PORT || '3168');
const certificate = process.env.HERTZBEAT_READER_TLS_CERT;
const key = process.env.HERTZBEAT_READER_TLS_KEY;
if (!sourceId || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/u.test(sourceId) || !origin || !Number.isInteger(port)
  || port < 1 || port > 65535 || Boolean(certificate) !== Boolean(key)) throw new Error('HERTZBEAT_READER_CONFIGURATION_INVALID');
try { token(); serviceToken(); } catch { throw new Error('HERTZBEAT_READER_CREDENTIALS_INVALID'); }
const managed = managedDatabasesEnabled();
const writeToken = credential(process.env, 'SLIDE_HERTZBEAT_WRITE_TOKEN');
const managePg = managedPostgresEnabled() ? createNativeDatabaseManager(origin, token) : undefined;
const manageMysql = managedMysql84Enabled() ? createNativeDatabaseManager(origin, token, fetch, 'mysql') : undefined;
const bindingsPasswordFile = process.env.HERTZBEAT_BINDINGS_DB_PASSWORD_FILE;
const dbPass = bindingsPasswordFile ? readFileSync(bindingsPasswordFile, 'utf8').trim() : undefined;
const databaseConfig = {
  host: process.env.HERTZBEAT_BINDINGS_DB_HOST,
  port: Number(process.env.HERTZBEAT_BINDINGS_DB_PORT || '3306'),
  user: process.env.HERTZBEAT_BINDINGS_DB_USER,
  password: dbPass,
  database: process.env.HERTZBEAT_BINDINGS_DB_NAME,
};
if (managed) {
  if (!databaseConfig.host || !databaseConfig.user || !databaseConfig.password || !databaseConfig.database
    || writeToken() === serviceToken()) throw new Error('HERTZBEAT_MANAGED_READER_CONFIGURATION_INVALID');
}
const pool = managed ? createPool({ ...databaseConfig, connectionLimit: 4, queueLimit: 20, connectTimeout: 3000 }) : undefined;
const options = {
  sourceId, origin, token, bindings: readHertzBeatBindings(), duckdb: process.env.HERTZBEAT_READER_WAREHOUSE === 'duckdb',
  allowMappedAlerts: process.env.HERTZBEAT_READER_NATIVE_ALERTS_ONLY === 'true',
  acceptedDefinitions: new Map<number, { jobId: unknown; definitionRevision: string }>(),
};
let read = pool ? undefined : createNativeHertzBeatReader(options);
let bindingRevision: string | undefined;
const bindingCache = pool ? createManagedBindingCache(pool, options.bindings) : undefined;

function send(reply: ServerResponse, status: number, body: object) {
  reply.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'private, no-store',
    'x-content-type-options': 'nosniff',
  }).end(JSON.stringify(body));
}

function authorized(request: IncomingMessage, credentialValue: () => string) {
  try {
    const received = Buffer.from(request.headers.authorization || '');
    const expected = Buffer.from(`Bearer ${credentialValue()}`);
    return received.length === expected.length && timingSafeEqual(received, expected);
  } catch {
    return false;
  }
}

async function handle(request: IncomingMessage, reply: ServerResponse) {
  const write = request.url === '/v1/manage-postgres' ? managePg : request.url === '/v1/manage-mysql84' ? manageMysql : undefined;
  if (request.method !== 'POST' || (!write && request.url !== '/v1/read')) return send(reply, 404, { error: 'NOT_FOUND' });
  if (!authorized(request, write ? writeToken : serviceToken)) return send(reply, 401, { error: 'UNAUTHORIZED' });
  if (request.headers['content-type'] !== 'application/json') return send(reply, 415, { error: 'INVALID_CONTENT_TYPE' });
  try {
    let size = 0;
    const chunks: Buffer[] = [];
    for await (const chunk of request) {
      size += chunk.length;
      if (size > 4096) return send(reply, 413, { error: 'REQUEST_TOO_LARGE' });
      chunks.push(chunk);
    }
    let input: unknown;
    try { input = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return send(reply, 400, { error: 'INVALID_JSON' }); }
    if (write) {
      const data = await write(input);
      bindingCache?.invalidate();
      return send(reply, 200, { data });
    }
    if (bindingCache) {
      const { bindings, revision } = await bindingCache.load();
      if (revision !== bindingRevision) {
        read = createNativeHertzBeatReader({ ...options, bindings });
        bindingRevision = revision;
      }
    }
    return send(reply, 200, { data: await read!(input) });
  } catch (error) {
    if (error instanceof InvalidHertzBeatRead) return send(reply, 400, { error: 'HERTZBEAT_READ_INVALID' });
    return send(reply, 502, { error: 'HERTZBEAT_READ_UNAVAILABLE' });
  }
}

const server = certificate && key
  ? createHttpsServer({ cert: readFileSync(certificate), key: readFileSync(key), minVersion: 'TLSv1.2' }, handle)
  : createServer(handle);
server.requestTimeout = 12_000;
server.headersTimeout = 4_000;
server.listen(port, host, () => console.info('HertzBeat restricted reader ready'));
const stop = () => server.close(() => { void pool?.end(); });
process.once('SIGTERM', stop);
process.once('SIGINT', stop);
