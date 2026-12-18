import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { connect as tlsConnect, type TLSSocket } from 'node:tls';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { signFeishuWebhookPayload } from '../../feishu-webhook.js';
import { OutboundPolicyError, resolveOutboundTarget, type AuthorizedOutboundTarget } from '../../security/outbound-policy.js';
import { readOrigin } from './transport.js';
import { openFeishuNoticeWindow, type NoticeMember } from './feishu-notice-window.js';

const host = 'open.feishu.cn';
const channelIdPattern = /^[a-z0-9][a-z0-9_-]{0,47}$/u;
const hexToken = /^[a-f0-9]{64}$/u;
const queueId = /^[a-f0-9-]{36}$/u;
const positive = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

function object(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
}

type Result = { outcome: 'accepted' | 'failed' | 'unknown'; httpStatus: number | null; providerCode?: number };
type Member = { id: number; startAt: number; fingerprintHash: string };
type Receipt = Result & { channel: string; attemptId: string; observedAt: number; members: Member[] };

export function feishuResult(status: number, body: string): Result {
  if (status >= 400 && status <= 599) return { outcome: 'failed', httpStatus: status };
  if (status >= 200 && status < 300) {
    try {
      const data = object(JSON.parse(body));
      const code = data?.code;
      if (code === 0) return { outcome: 'accepted', httpStatus: status, providerCode: code };
      if (positive(code) && code <= 2_147_483_647) return { outcome: 'failed', httpStatus: status, providerCode: code };
    } catch { /* The HTTP response does not establish the channel result. */ }
  }
  return { outcome: 'unknown', httpStatus: status >= 200 && status < 400 ? status : null };
}

function readSecret(path?: string) {
  if (!path) throw new Error('RECEIPT_CHANNEL_CONFIG_INVALID');
  return readFileSync(path, 'utf8').trim();
}

function readToken(path?: string) {
  const value = readSecret(path);
  if (!hexToken.test(value)) throw new Error('RECEIPT_CHANNEL_CREDENTIAL_INVALID');
  return value;
}

function persistPending(directory: string, receipt: Receipt) {
  const prefix = join(directory, receipt.attemptId);
  const fd = openSync(prefix + '.writing', 'wx', 0o600);
  try {
    writeFileSync(fd, JSON.stringify(receipt));
    fsyncSync(fd);
  } finally { closeSync(fd); }
  renameSync(prefix + '.writing', prefix + '.pending');
  const folder = openSync(directory, 'r');
  try { fsyncSync(folder); } finally { closeSync(folder); }
}

const transientTlsErrors = new Set(['ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH']);

function errorCode(error: unknown): string | undefined {
  if (error instanceof OutboundPolicyError) return error.reasonCode;
  return error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined;
}

function tlsFailure(code: string) {
  return Object.assign(new Error('Feishu TLS connection failed'), { code });
}

function dialFeishu(address: string, timeout: AbortSignal): Promise<TLSSocket> {
  return new Promise((resolve, reject) => {
    timeout.throwIfAborted();
    const socket = tlsConnect({ host: address, port: 443, servername: host, rejectUnauthorized: true });
    function cleanup() {
      timeout.removeEventListener('abort', expired);
      socket.off('error', failed);
      socket.off('close', closed);
      socket.off('secureConnect', connected);
    }
    function failed(error: Error) {
      cleanup();
      socket.destroy();
      reject(error);
    }
    function expired() { failed(tlsFailure('ETIMEDOUT')); }
    function closed() { failed(tlsFailure('ECONNRESET')); }
    function connected() {
      if (!socket.authorized) { failed(tlsFailure('FEISHU_TLS_UNAUTHORIZED')); return; }
      cleanup();
      resolve(socket);
    }
    timeout.addEventListener('abort', expired, { once: true });
    socket.once('error', failed).once('close', closed).once('secureConnect', connected);
  });
}

function resolveFeishu(url: URL, signal: AbortSignal): Promise<AuthorizedOutboundTarget> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const expired = () => reject(signal.reason);
    signal.addEventListener('abort', expired, { once: true });
    void resolveOutboundTarget(url.href, { allowedHosts: [host] }).then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', expired));
  });
}

export async function postFeishu(url: URL, payload: string, attemptId: string): Promise<Result> {
  let httpStatus: number | undefined;
  let stage: 'resolve' | 'handshake' | 'response' = 'resolve';
  let socket: TLSSocket | undefined;
  let dials = 0;
  let signal = AbortSignal.timeout(8_000);
  try {
    const target = await resolveFeishu(url, signal);
    signal.throwIfAborted();
    stage = 'handshake';
    const addresses = [...new Set(target.addresses)].slice(0, 2);
    if (addresses.length === 1) addresses.push(addresses[0]);
    for (const address of addresses) {
      dials++;
      const finalDial = dials === addresses.length;
      try {
        const dialSignal = finalDial ? signal : AbortSignal.any([signal, AbortSignal.timeout(1_500)]);
        socket = await dialFeishu(address, dialSignal);
        break;
      } catch (error) {
        const reason = errorCode(error);
        if (finalDial || signal.aborted || !reason || !transientTlsErrors.has(reason)) throw error;
        console.warn('Retrying Feishu TLS handshake before sending', { attemptId, dial: dials, reason });
      }
    }
    signal.throwIfAborted();
    const authenticated = socket;
    if (!authenticated) throw tlsFailure('FEISHU_TLS_UNAVAILABLE');
    stage = 'response';
    // Feishu gets a full response window even when establishing TLS took longer.
    signal = AbortSignal.timeout(15_000);
    // After the HTTP request is created its delivery is ambiguous on error.
    // The preflight is the only part that may open another connection.
    return await new Promise<Result>((complete, reject) => {
      const out = httpsRequest(target.url, {
        method: 'POST', defaultPort: 443, createConnection: () => authenticated,
        signal, headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) },
      }, response => {
        httpStatus = response.statusCode;
        const chunks: Buffer[] = [];
        let length = 0;
        response.on('error', reject);
        response.on('data', (chunk: Buffer) => {
          length += chunk.length;
          if (length > 8192) response.destroy(new Error('RECEIPT_CHANNEL_RESPONSE_TOO_LARGE'));
          else chunks.push(chunk);
        });
        response.on('end', () => complete(feishuResult(httpStatus ?? 0, Buffer.concat(chunks).toString('utf8'))));
      });
      out.on('error', reject);
      out.end(payload);
    });
  } catch (error) {
    const code = errorCode(error);
    console.warn('Feishu response unavailable', {
      attemptId, stage, dials,
      reason: signal.aborted ? 'timeout'
        : code && /^(E[A-Z0-9_]{2,30}|ERR_[A-Z0-9_]{1,35}|FEISHU_TLS_[A-Z_]+|DNS_FAILED|PRIVATE_ADDRESS|HOST_DENIED|PORT_DENIED|INVALID_URL|UNSUPPORTED_SCHEME)$/u.test(code) ? code : 'transport',
      headersReceived: httpStatus !== undefined,
    });
    return feishuResult(httpStatus ?? 0, '');
  } finally { socket?.destroy(); }
}

async function readPayload(request: IncomingMessage) {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of request) {
    length += chunk.length;
    if (length > 131_072) throw new Error('RECEIPT_CHANNEL_REQUEST_TOO_LARGE');
    chunks.push(chunk);
  }
  const input = object(JSON.parse(Buffer.concat(chunks).toString('utf8')));
  if (!input || !Array.isArray(input.members)
    || input.members.length < 1 || input.members.length > 50) throw new Error('RECEIPT_CHANNEL_REQUEST_INVALID');
  const payload = object(input.payload);
  const onCall = Object.keys(input).length === 1;
  if (!onCall && (Object.keys(input).length !== 2 || !payload || payload.msg_type !== 'text'
      || typeof object(payload.content)?.text !== 'string'
      || Object.keys(payload).length !== 2 || Object.keys(object(payload.content)!).length !== 1)) {
    throw new Error('RECEIPT_CHANNEL_REQUEST_INVALID');
  }
  const seen = new Set<string>();
  const entries = input.members.map((item: unknown) => {
    const member = object(item);
    if (!member || Object.keys(member).length !== (onCall ? 5 : 3) || !positive(member.id) || !positive(member.startAt)
      || member.startAt > Date.now() || typeof member.fingerprint !== 'string' || !member.fingerprint
      || member.fingerprint.length > 2048 || /[\u0000-\u001f\u007f]/u.test(member.fingerprint)) {
      throw new Error('RECEIPT_CHANNEL_REQUEST_INVALID');
    }
    const key = `${member.id}:${member.startAt}`;
    if (seen.has(key)) throw new Error('RECEIPT_CHANNEL_REQUEST_INVALID');
    seen.add(key);
    const identity: Member = { id: member.id, startAt: member.startAt,
      fingerprintHash: createHash('sha256').update(JSON.stringify(member.fingerprint)).digest('hex') };
    if (!onCall) return { identity };
    if ((member.status !== 'firing' && member.status !== 'resolved') || typeof member.message !== 'string'
      || !member.message.trim() || member.message.length > 2048 || /[\u0000-\u0008\u000b-\u001f\u007f]/u.test(member.message)) {
      throw new Error('RECEIPT_CHANNEL_REQUEST_INVALID');
    }
    const notice: NoticeMember = { ...identity, status: member.status };
    return { identity, notice, message: member.message };
  });
  return { payload, entries };
}

export function startFeishuReceiptReceiver(env: NodeJS.ProcessEnv) {
  const channel = env.RECEIPT_CHANNEL_ID;
  const directory = env.RECEIPT_SPOOL;
  const origin = readOrigin(env.SLIDE_RECEIPT_ORIGIN);
  const listenHost = env.RECEIPT_LISTEN_HOST ?? '0.0.0.0';
  const port = Number(env.RECEIPT_PORT ?? '8080');
  if (!channel || !channelIdPattern.test(channel) || !directory || !origin || !positive(port) || port > 65535) {
    throw new Error('RECEIPT_CHANNEL_CONFIG_INVALID');
  }
  const webhookToken = readToken(env.HERTZBEAT_WEBHOOK_TOKEN_FILE);
  const slideToken = readToken(env.SLIDE_RECEIPT_TOKEN_FILE);
  if (webhookToken === slideToken) throw new Error('RECEIPT_CHANNEL_CREDENTIAL_INVALID');
  const target = new URL(readSecret(env.FEISHU_WEBHOOK_URL_FILE));
  if (target.protocol !== 'https:' || target.hostname !== host || target.port || target.username || target.password
    || target.search || target.hash || !/^\/open-apis\/bot\/v2\/hook\/[A-Za-z0-9_-]+$/u.test(target.pathname)) {
    throw new Error('RECEIPT_CHANNEL_TARGET_INVALID');
  }
  const signingKey = env.FEISHU_SIGNING_SECRET_FILE ? readSecret(env.FEISHU_SIGNING_SECRET_FILE) : undefined;
  if (signingKey === '') throw new Error('RECEIPT_CHANNEL_CREDENTIAL_INVALID');
  const receiptUrl = new URL('/api/monitoring/hertzbeat/delivery-receipts', origin);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const noticeWindow = openFeishuNoticeWindow(directory);
  // Only one replica may own this persistent spool.
  for (const entry of readdirSync(directory)) {
    const [id, suffix, remainder] = entry.split('.');
    if (!queueId.test(id) || remainder) continue;
    const file = join(directory, entry);
    if (suffix === 'writing') unlinkSync(file);
    if (suffix === 'pending') renameSync(file, join(directory, id + '.ready'));
  }
  let uploading = false;
  async function upload() {
    if (uploading) return;
    uploading = true;
    try {
      for (const file of readdirSync(directory).filter(entry => entry.endsWith('.ready') && queueId.test(entry.slice(0, -6))).slice(0, 20)) {
        const path = join(directory, file);
        const response = await fetch(receiptUrl, {
          method: 'POST', redirect: 'error', signal: AbortSignal.timeout(4_000),
          headers: { Authorization: 'Bearer ' + slideToken, 'X-Slide-Receipt-Channel': channel!, 'Content-Type': 'application/json' },
          body: readFileSync(path),
        });
        await response.body?.cancel();
        if (response.status === 204) unlinkSync(path);
        else if (response.status === 400 || response.status === 409) {
          renameSync(path, path + '.rejected');
          console.warn('Receipt rejected by Slide', file, response.status);
        } else {
          console.warn('Receipt upload unavailable', response.status);
          break;
        }
      }
    } catch { console.warn('Receipt upload unavailable'); }
    finally { uploading = false; }
  }
  let dispatchTail = Promise.resolve();
  let awaitingDispatch = 0;
  const server = createServer({ requestTimeout: 10_000, headersTimeout: 5_000 }, async (request, reply) => {
    if (request.method === 'GET' && request.url === '/health') {
      reply.writeHead(200, { 'Content-Type': 'application/json' }).end('{"status":"ok"}');
      return;
    }
    if (request.method !== 'POST' || request.url !== '/webhook') { reply.writeHead(404).end(); return; }
    const header = /^Bearer ([a-f0-9]{64})$/u.exec(request.headers.authorization ?? '');
    if (!header || !timingSafeEqual(Buffer.from(header[1]), Buffer.from(webhookToken))) {
      reply.writeHead(401).end();
      return;
    }
    if (request.headers['content-type']?.split(';', 1)[0] !== 'application/json') { reply.writeHead(415).end(); return; }
    let body;
    try { body = await readPayload(request); }
    catch { reply.writeHead(400).end(); return; }
    if (awaitingDispatch >= 12) { reply.writeHead(503).end(); return; }
    awaitingDispatch++;
    const previous = dispatchTail;
    let release!: () => void;
    dispatchTail = new Promise<void>(resolve => { release = resolve; });
    try {
      await previous;
      const observedAt = Date.now();
      const orphanRecoveries = body.entries.flatMap(entry => entry.notice && noticeWindow.orphanRecovery(entry.notice) ? [entry.notice] : []);
      if (orphanRecoveries.length) {
        try { noticeWindow.reserve(orphanRecoveries, observedAt); }
        catch { reply.writeHead(503).end(); return; }
      }
      const entries = body.entries.filter(entry => !entry.notice || noticeWindow.eligible(entry.notice, observedAt));
      if (!entries.length) { reply.writeHead(204).end(); return; }
      const message = body.payload ?? { msg_type: 'text', content: { text: entries.map(entry => entry.message).join('\n\n') } };
      const payload = JSON.stringify(signingKey ? signFeishuWebhookPayload(message, signingKey) : message);
      if (Buffer.byteLength(payload) > 20_000) { reply.writeHead(413).end(); return; }
      const initial: Receipt = { channel, attemptId: randomUUID(), members: entries.map(entry => entry.identity),
        observedAt, outcome: 'unknown', httpStatus: null };
      try {
        if (readdirSync(directory).length >= 5000) throw new Error('RECEIPT_QUEUE_FULL');
        persistPending(directory, initial);
        if (!body.payload) noticeWindow.reserve(entries.map(entry => entry.notice!), observedAt);
      } catch {
        // No request was sent. Leave an already persisted provisional entry for
        // recovery after an ambiguous persistence failure.
        console.error('Receipt spool unavailable before dispatch');
        reply.writeHead(503).end();
        return;
      }
      const result = await postFeishu(target, payload, initial.attemptId);
      const base = join(directory, initial.attemptId);
      let finalized = false;
      try {
        persistPending(directory, { ...initial, ...result, observedAt: Date.now() });
        renameSync(base + '.pending', base + '.ready');
        finalized = true;
      } catch {
        console.error('Feishu result could not be finalized in the receipt spool');
        try {
          if (existsSync(base + '.pending')) renameSync(base + '.pending', base + '.ready');
          if (existsSync(base + '.writing')) unlinkSync(base + '.writing');
        } catch { console.error('Feishu provisional receipt could not be finalized'); }
      }
      void upload();
      reply.writeHead(finalized && result.outcome === 'accepted' ? 204 : 502).end();
    } finally {
      awaitingDispatch--;
      release();
    }
  });
  const timer = setInterval(() => void upload(), 5000).unref();
  server.once('close', () => clearInterval(timer));
  server.listen(port, listenHost);
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try { startFeishuReceiptReceiver(process.env); }
  catch { console.error('Feishu receipt receiver configuration or spool unavailable'); process.exitCode = 1; }
}
