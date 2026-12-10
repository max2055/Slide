import { EventEmitter } from 'node:events';
import { describe, expect, it, beforeEach, vi } from 'vitest';

const io = vi.hoisted(() => ({ dial: vi.fn(), post: vi.fn(), resolve: vi.fn() }));
vi.mock('node:tls', () => ({ connect: io.dial }));
vi.mock('node:https', () => ({ request: io.post }));
vi.mock('../../security/outbound-policy.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../security/outbound-policy.js')>(), resolveOutboundTarget: io.resolve,
}));

import { postFeishu } from './receipt-feishu.js';

const destination = new URL('https://open.feishu.cn/open-apis/bot/v2/hook/fixture');
const attemptId = 'fixture-attempt';
const testBody = '{"msg_type":"text","content":{"text":"验收"}}';
const reset = () => Object.assign(new Error('fixture reset'), { code: 'ECONNRESET' });

function dial(error?: Error) {
  const socket = Object.assign(new EventEmitter(), { authorized: !error, destroy: vi.fn() });
  queueMicrotask(() => error ? socket.emit('error', error) : socket.emit('secureConnect'));
  return socket;
}

function http(receive: () => void) {
  return Object.assign(new EventEmitter(), {
    end: vi.fn(() => queueMicrotask(receive)),
  });
}

describe('Feishu TLS selection and single-post boundary', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    io.resolve.mockResolvedValue({ url: destination, addresses: ['203.0.113.10', '203.0.113.11'] });
  });

  it('falls back after transient TLS failure and submits one POST over an authenticated socket', async () => {
    let authenticated: ReturnType<typeof dial>;
    io.dial.mockImplementationOnce(() => dial(reset())).mockImplementationOnce(() => {
      authenticated = dial();
      return authenticated;
    });
    io.post.mockImplementation((url, options, onReply) => {
      expect(url).toBe(destination);
      expect(options).toMatchObject({ method: 'POST', defaultPort: 443 });
      expect(options.createConnection()).toBe(authenticated);
      return http(() => {
        const response = Object.assign(new EventEmitter(), { statusCode: 200 });
        onReply(response);
        response.emit('data', Buffer.from('{"code":0}'));
        response.emit('end');
      });
    });
    expect(await postFeishu(destination, testBody, attemptId))
      .toEqual({ outcome: 'accepted', httpStatus: 200, providerCode: 0 });
    expect(io.dial).toHaveBeenNthCalledWith(2, {
      host: '203.0.113.11', port: 443, servername: 'open.feishu.cn', rejectUnauthorized: true,
    });
    expect(io.post).toHaveBeenCalledTimes(1);
    expect(io.post.mock.results[0].value.end).toHaveBeenCalledExactlyOnceWith(testBody);
  });

  it('keeps a lost HTTP response unknown and never replays the POST', async () => {
    io.dial.mockImplementation(() => dial());
    const request = http(() => request.emit('error', reset()));
    io.post.mockReturnValue(request);
    expect(await postFeishu(destination, testBody, attemptId)).toEqual({ outcome: 'unknown', httpStatus: null });
    expect(io.dial).toHaveBeenCalledTimes(1);
    expect(io.post).toHaveBeenCalledTimes(1);
    expect(request.end).toHaveBeenCalledExactlyOnceWith(testBody);
  });

  it('does not fall back or send on certificate verification failure', async () => {
    const badCert = Object.assign(new Error('fixture SAN mismatch'), { code: 'ERR_TLS_CERT_ALTNAME_INVALID' });
    io.dial.mockImplementation(() => dial(badCert));
    expect(await postFeishu(destination, testBody, attemptId)).toEqual({ outcome: 'unknown', httpStatus: null });
    expect(io.dial).toHaveBeenCalledTimes(1);
    expect(io.post).not.toHaveBeenCalled();
  });
});
