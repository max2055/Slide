// A local notification endpoint for three controlled transport outcomes.
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';

const { HERTZBEAT_WEBHOOK_TOKEN_FILE, SLIDE_RECEIPT_TOKEN_FILE, SLIDE_RECEIPT_ORIGIN, RECEIPT_SPOOL } = process.env;
const token = (file) => {
  const value = readFileSync(file, 'utf8').trim();
  if (!/^[a-f0-9]{64}$/u.test(value)) throw new Error('Invalid receipt pilot token');
  return value;
};
const webhookToken = token(HERTZBEAT_WEBHOOK_TOKEN_FILE);
if (webhookToken === token(SLIDE_RECEIPT_TOKEN_FILE)) throw new Error('Use distinct credentials');
const origin = new URL(SLIDE_RECEIPT_ORIGIN);
if (origin.href !== origin.origin + '/' || !['http:', 'https:'].includes(origin.protocol)) throw new Error('Invalid Slide origin');
const receiptUrl = new URL('/api/monitoring/hertzbeat/delivery-receipts', origin);
mkdirSync(RECEIPT_SPOOL, { recursive: true, mode: 0o700 });

const targets = new Map([
  ['/accepted', { channel: 'webhook-accepted', status: 200 }],
  ['/failed', { channel: 'webhook-failed', status: 503 }],
  ['/unknown', { channel: 'webhook-no-response', status: null }],
]);
const maxBody = 131_072;
const regularFile = /^[a-f0-9-]{36}\.json$/u;
const positive = value => Number.isSafeInteger(value) && value > 0;
let uploading = false;

function store(receipt) {
  try {
    const temporary = join(RECEIPT_SPOOL, receipt.attemptId + '.tmp');
    writeFileSync(temporary, JSON.stringify(receipt), { mode: 0o600, flag: 'wx' });
    renameSync(temporary, join(RECEIPT_SPOOL, receipt.attemptId + '.json'));
    console.info('Observed receipt', receipt.attemptId, receipt.channel, receipt.outcome, receipt.httpStatus);
  } catch {
    console.error('Could not persist local receipt');
  }
}

async function upload() {
  if (uploading) return;
  uploading = true;
  try {
    const files = readdirSync(RECEIPT_SPOOL).filter(name => regularFile.test(name)).slice(0, 20);
    for (const name of files) {
      const file = join(RECEIPT_SPOOL, name);
      const response = await fetch(receiptUrl, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(4_000),
        headers: { Authorization: 'Bearer ' + token(SLIDE_RECEIPT_TOKEN_FILE), 'Content-Type': 'application/json' },
        body: readFileSync(file),
      });
      await response.body?.cancel();
      if (response.status === 204) unlinkSync(file);
      else if ([400, 409].includes(response.status)) {
        renameSync(file, file + '.rejected');
        console.warn('Receipt rejected by Slide', name, response.status);
      } else break;
    }
  } catch {
    console.warn('Receipt upload unavailable');
  } finally { uploading = false; }
}

async function receive(request, reply) {
  const target = targets.get(request.url);
  if (!target || request.method !== 'POST') { reply.writeHead(404).end(); return; }
  const presented = /^Bearer ([a-f0-9]{64})$/u.exec(request.headers.authorization ?? '');
  if (!presented || !timingSafeEqual(Buffer.from(presented[1]), Buffer.from(webhookToken))) {
    reply.writeHead(401).end();
    return;
  }
  if (request.headers['content-type']?.split(';', 1)[0] !== 'application/json') {
    reply.writeHead(415).end();
    return;
  }
  const chunks = [];
  let length = 0;
  for await (const chunk of request) {
    length += chunk.length;
    if (length > maxBody) { reply.writeHead(413).end(); return; }
    chunks.push(chunk);
  }
  let members;
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!body || Object.keys(body).length !== 1 || !Array.isArray(body.members)
      || !body.members.length || body.members.length > 50) throw new Error();
    const seen = new Set();
    members = body.members.map(member => {
      if (!member || Object.keys(member).length !== 3 || !positive(member.id) || !positive(member.startAt)
        || member.startAt > Date.now() || typeof member.fingerprint !== 'string' || !member.fingerprint
        || member.fingerprint.length > 2048 || /[\u0000-\u001f\u007f]/u.test(member.fingerprint)) throw new Error();
      const key = `${member.id}:${member.startAt}`;
      if (seen.has(key)) throw new Error();
      seen.add(key);
      return { id: member.id, startAt: member.startAt,
        fingerprintHash: createHash('sha256').update(JSON.stringify(member.fingerprint)).digest('hex') };
    });
  } catch { reply.writeHead(400).end(); return; }

  const attemptId = randomUUID();
  const record = (httpStatus) => store({
    attemptId, channel: target.channel, observedAt: Date.now(),
    outcome: httpStatus === null ? 'unknown' : httpStatus === 200 ? 'accepted' : 'failed',
    httpStatus, members,
  });
  if (reply.destroyed) { record(null); return; }
  let finished = false;
  reply.once('finish', () => { finished = true; record(target.status); });
  reply.once('close', () => { if (!finished) record(null); });
  if (target.status === null) reply.destroy();
  else reply.writeHead(target.status).end();
}

const server = createServer({ requestTimeout: 10_000, headersTimeout: 5_000 }, (request, reply) => {
  void receive(request, reply).catch(() => { if (!reply.destroyed) reply.destroy(); });
});
server.listen(8080, '0.0.0.0');
setInterval(() => void upload(), 2_000).unref();
