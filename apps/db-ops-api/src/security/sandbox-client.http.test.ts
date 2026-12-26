import http from 'node:http';
import { once } from 'node:events';
import { createHmac } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SandboxClient } from './sandbox-client.js';

const secret = 'local-http-fixture'.repeat(2), seen: string[] = [];
let server: http.Server, client: SandboxClient, statusCode = 200, responseBody = '{}';

describe('MAX-480 / #377 sandbox HTTP response contract', () => {
  beforeAll(async () => {
    server = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const expected = createHmac('sha256', secret).update(String(req.headers['x-slide-timestamp'])).update('.')
        .update(String(req.headers['x-slide-nonce'])).update('.').update(Buffer.concat(chunks)).digest('hex');
      if (req.headers['x-slide-signature'] !== expected) return void res.writeHead(401).end();
      seen.push(req.url!); res.writeHead(statusCode).end(responseBody);
    });
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    client = new SandboxClient(`http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`, secret);
  });

  afterAll(async () => {
    const closed = new Promise<void>((r, j) => server.close(err => err ? j(err) : r()));
    server.closeIdleConnections(); await closed;
  });

  const methods = [
    { name: 'status', url: '/v1/status', phase: 'STATUS', call: () => client.status() },
    { name: 'execute', url: '/v1/jobs', phase: 'REQUEST', call: () => client.execute({ runtime: 'node', command: ['node', 'main.mjs'] }) },
    { name: 'post scan', url: '/v1/network-scans', phase: 'REQUEST', call: () => client.scanDatabaseEndpoints({ cidr: '10.0.0.0/24', profile: 'common_databases' }) },
  ];
  for (const method of methods) {
    it.each([[502, '<html>private upstream detail</html>'], [404, ''], [429, '{"error":"private upstream detail"}']])(
      `${method.name} preserves HTTP %s without exposing the response body`, async (code, body) => {
        statusCode = code; responseBody = body;
        await expect(method.call()).rejects.toEqual(new Error(`SANDBOX_${method.phase}_FAILED:${code}`));
        expect(seen.at(-1)).toBe(method.url);
      },
    );
    it(`${method.name} rejects invalid successful JSON and returns valid JSON`, async () => {
      statusCode = 200; responseBody = 'private malformed body';
      await expect(method.call()).rejects.toEqual(new Error('SANDBOX_RESPONSE_INVALID'));
      responseBody = '{"status":"ok","jobId":"fixture-job"}';
      await expect(method.call()).resolves.toEqual({ status: 'ok', jobId: 'fixture-job' });
    });
  }
});
