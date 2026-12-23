import http, { type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface StubRequestRecord {
  method: string;
  path: string;
  query: Record<string, string>;
  headers: IncomingHttpHeaders;
  rawBody: string;
  jsonBody: unknown;
}

export interface StubResponseSpec {
  status?: number;
  headers?: Record<string, string>;
  body?: unknown;
}

export type StubRouteHandler =
  | StubResponseSpec
  | ((req: StubRequestRecord) => StubResponseSpec | Promise<StubResponseSpec>);

export interface HertzBeatStubHandle {
  origin: string;
  port: number;
  requests: StubRequestRecord[];
  close(): Promise<void>;
}

function readRequestBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

export async function startHertzBeatStub(
  routes: Record<string, StubRouteHandler> = {},
): Promise<HertzBeatStubHandle> {
  const requests: StubRequestRecord[] = [];
  const server = http.createServer(async (req, res) => {
    const method = (req.method ?? 'GET').toUpperCase();
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const rawBody = await readRequestBody(req);
    let jsonBody: unknown = undefined;
    if (rawBody.length > 0) {
      try {
        jsonBody = JSON.parse(rawBody);
      } catch {
        jsonBody = undefined;
      }
    }
    const record: StubRequestRecord = {
      method,
      path: url.pathname,
      query: Object.fromEntries(url.searchParams.entries()),
      headers: req.headers,
      rawBody,
      jsonBody,
    };
    requests.push(record);

    const handler = routes[`${method} ${url.pathname}`] ?? routes[url.pathname];
    if (!handler) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ code: 3, msg: `Unmatched stub route: ${method} ${url.pathname}` }));
      return;
    }

    try {
      const spec = typeof handler === 'function' ? await handler(record) : handler;
      const status = spec.status ?? 200;
      const body = spec.body === undefined ? '' : typeof spec.body === 'string' ? spec.body : JSON.stringify(spec.body);
      const headers: Record<string, string> = {
        ...(typeof spec.body === 'string' ? {} : { 'content-type': 'application/json' }),
        ...spec.headers,
      };
      res.writeHead(status, headers);
      res.end(body);
    } catch (error) {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const { port } = server.address() as AddressInfo;

  let closed = false;
  return {
    origin: `http://127.0.0.1:${port}`,
    port,
    requests,
    async close() {
      if (closed) return;
      closed = true;
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}
