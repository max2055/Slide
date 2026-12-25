import { createServer } from 'node:net';
import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { API_BIND_HOST, apiHealthProbeUrl, bindApiListener, readApiProbe, resetRecordedApiBind, resolveApiListenPort } from './api-listen.js';

const servers: Array<{ close: () => Promise<void> }> = [];
afterEach(async () => { resetRecordedApiBind(); await Promise.all(servers.splice(0).map(s => s.close())); });

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((res, rej) => { probe.once('error', rej); probe.listen(0, '127.0.0.1', () => res()); });
  const addr = probe.address(), port = typeof addr === 'object' && addr ? addr.port : 0;
  await new Promise<void>((res, rej) => probe.close(e => e ? rej(e) : res()));
  return port;
}

describe('API listen target', () => {
  it('resolves defaults, ignores HOST, rejects invalid ports, and formats probe URLs', () => {
    expect(resolveApiListenPort({})).toBe(3000);
    expect(readApiProbe({})).toEqual({ bindHost: API_BIND_HOST, port: 3000, probeUrl: 'http://localhost:3000/api/health' });
    expect(readApiProbe({ HOST: '10.9.9.9', PORT: '4010' })).toEqual({ bindHost: '0.0.0.0', port: 4010, probeUrl: 'http://localhost:4010/api/health' });
    expect(() => resolveApiListenPort({ PORT: 'abc', BACKEND_PORT: '4011' })).toThrow('无效的 API 监听端口：abc');
    expect(readApiProbe({ PORT: 'abc' })).toEqual({ bindHost: '0.0.0.0', error: '无效的 API 监听端口：abc' });
    expect(apiHealthProbeUrl('0.0.0.0', 3000)).toBe('http://localhost:3000/api/health');
    expect(apiHealthProbeUrl('::', 4010)).toBe('http://localhost:4010/api/health');
    expect(apiHealthProbeUrl('127.0.0.1', 4010)).toBe('http://127.0.0.1:4010/api/health');
    expect(apiHealthProbeUrl('::1', 4010)).toBe('http://[::1]:4010/api/health');
  });

  it.each([
    ['PORT', { PORT: '4010', BACKEND_PORT: '4011', API_PORT: '4012' }, 4010],
    ['BACKEND_PORT', { PORT: '', BACKEND_PORT: '4011', API_PORT: '4012' }, 4011],
    ['API_PORT', { PORT: '', BACKEND_PORT: '', API_PORT: '4012' }, 4012],
  ])('selects %s before lower-priority variables', (_name, env, port) => {
    expect(resolveApiListenPort(env)).toBe(port);
    expect(readApiProbe(env).probeUrl).toBe(`http://localhost:${port}/api/health`);
  });

  it('records OS-assigned ephemeral ports and binds first non-empty env variable on a real socket', async () => {
    const app1 = Fastify(); servers.push(app1); app1.get('/api/health', async () => ({ status: 'ok' }));
    const actual1 = await bindApiListener(app1, { PORT: '0', BACKEND_PORT: '3000' });
    expect(actual1).toBeGreaterThan(0); expect(actual1).not.toBe(3000);
    const res = await fetch(readApiProbe({ PORT: '3000' }).probeUrl!);
    expect(res.status).toBe(200); expect(await res.json()).toEqual({ status: 'ok' });
    expect(readApiProbe({ PORT: '3000' }).port).toBe(actual1);

    resetRecordedApiBind();
    const backend = await freePort(), app2 = Fastify(); servers.push(app2); app2.get('/api/health', async () => ({ status: 'ok' }));
    expect(await bindApiListener(app2, { PORT: '', BACKEND_PORT: String(backend), API_PORT: '3000', HOST: '10.9.9.9' })).toBe(backend);
    expect(app2.server.address()).toMatchObject({ address: '0.0.0.0', port: backend });
    expect((await fetch(`http://127.0.0.1:${backend}/api/health`)).status).toBe(200);
  });
});
