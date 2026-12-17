import { timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { Pool, RowDataPacket } from 'mysql2/promise';
import type { TransactionConnection } from '../../workflows/outbox-service.js';
import { eventRows } from './events-read.js';
import { alertAssociationBlocked, digest, type AlertRuleBinding } from './events-source.js';
import { credential } from './transport.js';

export const hertzBeatReceiptsPath = '/api/monitoring/hertzbeat/delivery-receipts';

type ReceiptChannel = { label: string; token: () => string };
export type ReceiptConfig = { channels: ReadonlySet<string> } & (
  { token: () => string; channelSettings?: never } |
  { channelSettings: ReadonlyMap<string, ReceiptChannel>; token?: never }
);

const channelPattern = /^[a-z0-9][a-z0-9_-]{0,47}$/u;
const attemptPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
const positive = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

function receiptCredential(file: string) {
  const read = credential({ SLIDE_HERTZBEAT_RECEIPT_TOKEN_FILE: file }, 'SLIDE_HERTZBEAT_RECEIPT_TOKEN');
  return () => {
    const value = read();
    if (!/^[a-f0-9]{64}$/u.test(value)) throw new Error('HERTZBEAT_RECEIPT_CREDENTIAL_INVALID');
    return value;
  };
}

export function readHertzBeatReceiptConfig(env: NodeJS.ProcessEnv = process.env): ReceiptConfig | undefined {
  const catalogFile = env.SLIDE_HERTZBEAT_RECEIPT_CHANNELS_FILE;
  const legacyTokenFile = env.SLIDE_HERTZBEAT_RECEIPT_TOKEN_FILE;
  const legacyChannels = env.SLIDE_HERTZBEAT_RECEIPT_CHANNELS;
  if (catalogFile) {
    try {
      if (!isAbsolute(catalogFile) || legacyTokenFile || legacyChannels) throw new Error();
      const entries: unknown = JSON.parse(readFileSync(catalogFile, 'utf8'));
      if (!Array.isArray(entries) || entries.length < 1 || entries.length > 32) throw new Error();
      const channelSettings = new Map<string, ReceiptChannel>();
      const credentials = new Set<string>();
      for (const input of entries) {
        const item = record(input, ['id', 'label', 'tokenFile']);
        if (!item || typeof item.id !== 'string' || !channelPattern.test(item.id) || channelSettings.has(item.id)
          || typeof item.label !== 'string' || !item.label || item.label.length > 80 || item.label.trim() !== item.label
          || /[\u0000-\u001f\u007f]/u.test(item.label)
          || typeof item.tokenFile !== 'string' || !isAbsolute(item.tokenFile)) throw new Error();
        const token = receiptCredential(item.tokenFile);
        const initial = token();
        if (credentials.has(initial)) throw new Error();
        credentials.add(initial);
        channelSettings.set(item.id, { label: item.label, token: () => initial });
      }
      return { channels: new Set(channelSettings.keys()), channelSettings };
    } catch {
      throw new Error('HERTZBEAT_RECEIPT_CONFIG_INVALID');
    }
  }

  if (!legacyTokenFile && !legacyChannels) return;
  const channels = (legacyChannels ?? '').split(',');
  if (!legacyTokenFile || channels.length > 32 || channels.some(channel => !channelPattern.test(channel))) {
    throw new Error('HERTZBEAT_RECEIPT_CONFIG_INVALID');
  }
  const token = receiptCredential(legacyTokenFile);
  token();
  return { channels: new Set(channels), token };
}

function record(value: unknown, keys: readonly string[]): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const object = value as Record<string, unknown>;
  return Object.keys(object).length === keys.length && keys.every(key => Object.hasOwn(object, key)) ? object : undefined;
}

type Outcome = 'accepted' | 'failed' | 'unknown';
function parseReceipt(value: unknown, config: ReceiptConfig, now: number) {
  const fields = ['attemptId', 'channel', 'observedAt', 'outcome', 'httpStatus', 'members'];
  if (value && typeof value === 'object' && Object.hasOwn(value, 'providerCode')) fields.push('providerCode');
  const body = record(value, fields);
  if (!body) return;
  const { attemptId, channel, observedAt, outcome, httpStatus, members, providerCode } = body;
  if (typeof attemptId !== 'string' || !attemptPattern.test(attemptId)
    || typeof channel !== 'string' || !config.channels.has(channel)
    || !positive(observedAt) || observedAt > now + 60_000
    || !Array.isArray(members) || members.length < 1 || members.length > 50) return;
  if (!config.channelSettings && (providerCode !== undefined || outcome === 'unknown' && httpStatus !== null)) return;
  const successfulHttp = positive(httpStatus) && httpStatus >= 200 && httpStatus <= 299;
  if (!(outcome === 'accepted' && successfulHttp && (providerCode === undefined || providerCode === 0)
    || outcome === 'failed' && (positive(httpStatus) && httpStatus >= 400 && httpStatus <= 599 && providerCode === undefined
      || successfulHttp && positive(providerCode) && providerCode <= 2_147_483_647)
    || outcome === 'unknown' && providerCode === undefined
      && (httpStatus === null || positive(httpStatus) && httpStatus >= 200 && httpStatus <= 399))) return;

  const parsed: { upstreamId: number; startedAt: number; fingerprintHash: string }[] = [];
  const seen = new Set<string>();
  for (const entry of members) {
    const member = record(entry, ['id', 'startAt', 'fingerprintHash']);
    if (!member || !positive(member.id) || !positive(member.startAt) || member.startAt > observedAt
      || typeof member.fingerprintHash !== 'string' || !/^[a-f0-9]{64}$/u.test(member.fingerprintHash)) return;
    const key = `${member.id}:${member.startAt}`;
    if (seen.has(key)) return;
    seen.add(key);
    parsed.push({ upstreamId: member.id, startedAt: member.startAt, fingerprintHash: member.fingerprintHash });
  }
  parsed.sort((a, b) => a.upstreamId - b.upstreamId || a.startedAt - b.startedAt);
  return { attemptId, channel, observedAt, outcome: outcome as Outcome,
    httpStatus: typeof httpStatus === 'number' ? httpStatus : null, members: parsed,
    ...(typeof providerCode === 'number' ? { providerCode } : {}) };
}

type Receipt = NonNullable<ReturnType<typeof parseReceipt>>;

async function persist(pool: Pool, sourceId: string, receipt: Receipt): Promise<boolean> {
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const payloadHash = digest(receipt);
    await connection.execute(`INSERT INTO hertzbeat_delivery_receipts
      (source_id, attempt_id, channel, observed_ms, outcome, http_status, provider_code, payload_hash)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE attempt_id = attempt_id`,
    [sourceId, receipt.attemptId, receipt.channel, receipt.observedAt, receipt.outcome, receipt.httpStatus, receipt.providerCode ?? null, payloadHash]);
    const [[saved]] = await connection.execute<RowDataPacket[]>(`SELECT payload_hash FROM hertzbeat_delivery_receipts
      WHERE source_id = ? AND attempt_id = ? FOR UPDATE`, [sourceId, receipt.attemptId]);
    if (!saved || !payloadHash.equals(saved.payload_hash)) {
      await connection.rollback();
      return false;
    }
    await connection.execute(`INSERT INTO hertzbeat_delivery_receipt_members
        (source_id, attempt_id, upstream_id, started_ms, fingerprint_hash)
        VALUES ${receipt.members.map(() => '(?, ?, ?, ?, ?)').join(', ')}
        ON DUPLICATE KEY UPDATE attempt_id = attempt_id`,
    receipt.members.flatMap(member => [sourceId, receipt.attemptId, member.upstreamId, member.startedAt, Buffer.from(member.fingerprintHash, 'hex')]));
    await connection.commit();
    return true;
  } catch (error) {
    await connection.rollback().catch(() => undefined);
    throw error;
  } finally {
    connection.release();
  }
}

export function registerHertzBeatReceiptIngest(
  app: FastifyInstance,
  sourceId: string | (() => Promise<string | undefined>),
  pool: () => Pool | null,
  config: ReceiptConfig,
) {
  app.post(hertzBeatReceiptsPath, {
    bodyLimit: 131_072,
    onRequest: async (request, reply) => {
      reply.header('Cache-Control', 'private, no-store');
      const match = /^Bearer ([a-f0-9]{64})$/u.exec(request.headers.authorization ?? '');
      const channel = request.headers['x-slide-receipt-channel'];
      const token = config.channelSettings
        ? typeof channel === 'string' ? config.channelSettings.get(channel)?.token : undefined
        : config.token;
      if (!match || !token) return reply.code(401).send({ error: 'RECEIPT_AUTH_REQUIRED' });
      let expected: string;
      try { expected = token(); }
      catch { return reply.code(503).send({ error: 'RECEIPT_UNAVAILABLE' }); }
      if (!timingSafeEqual(Buffer.from(match[1]), Buffer.from(expected))) {
        return reply.code(401).send({ error: 'RECEIPT_AUTH_REQUIRED' });
      }
    },
  }, async (request, reply) => {
    if (Object.keys(request.query as object).length) return reply.code(400).send({ error: 'RECEIPT_INVALID' });
    const receipt = parseReceipt(request.body, config, Date.now());
    if (!receipt || (config.channelSettings && receipt.channel !== request.headers['x-slide-receipt-channel'])) {
      return reply.code(400).send({ error: 'RECEIPT_INVALID' });
    }
    try {
      const activeSourceId = typeof sourceId === 'function' ? await sourceId() : sourceId;
      if (!activeSourceId) return reply.code(503).send({ error: 'RECEIPT_UNAVAILABLE' });
      const connection = pool();
      if (!connection) throw new Error('RECEIPT_STORE_UNAVAILABLE');
      if (!await persist(connection, activeSourceId, receipt)) return reply.code(409).send({ error: 'RECEIPT_CONFLICT' });
      return reply.code(204).send();
    } catch {
      request.log.warn({ requestId: request.id }, 'Monitoring delivery receipt persistence failed');
      return reply.code(503).send({ error: 'RECEIPT_UNAVAILABLE' });
    }
  });
}

interface VisibleReceipt extends RowDataPacket {
  alert_id: number | string;
  started_ms: number | string;
  binding_key: Buffer;
  attempt_id: string;
  channel: string;
  observed_ms: number | string;
  outcome: Outcome;
  http_status: number | null;
  provider_code: number | null;
}

export async function readVisibleHertzBeatReceipts(connection: Pick<TransactionConnection, 'execute'>, sourceId: string,
  rules: readonly AlertRuleBinding[], offset: number, limit: number, channels?: ReceiptConfig['channelSettings']) {
  if (!rules.length) return [];
  const ruleLabels = new Map(rules.map(rule => [rule.key.toString('hex'), rule.metricLabel]));
  const rows = await eventRows<VisibleReceipt>(connection, `SELECT a.id AS alert_id, a.started_ms, a.binding_key,
      r.attempt_id, r.channel, r.observed_ms, r.outcome, r.http_status, r.provider_code
    FROM hertzbeat_delivery_receipts r
    JOIN hertzbeat_delivery_receipt_members m ON m.source_id = r.source_id AND m.attempt_id = r.attempt_id
    JOIN hertzbeat_alert_occurrences a ON a.source_id = m.source_id AND a.upstream_id = m.upstream_id
      AND a.started_ms = m.started_ms AND a.fingerprint_hash = m.fingerprint_hash
    WHERE r.source_id = ? AND a.verification_pending <> ? AND a.binding_key IN (${rules.map(() => '?').join(', ')})
    ORDER BY r.observed_ms DESC, r.attempt_id DESC, a.id DESC LIMIT ? OFFSET ? FOR SHARE`,
  [sourceId, alertAssociationBlocked, ...rules.map(rule => rule.key), limit, offset]);
  return rows.map(row => ({
    alertId: Number(row.alert_id), alertTitle: ruleLabels.get(row.binding_key.toString('hex'))!,
    startedAt: Number(row.started_ms), attemptId: row.attempt_id, channel: row.channel,
    ...(channels?.has(row.channel) ? { channelLabel: channels.get(row.channel)!.label } : {}),
    ...(row.provider_code !== null ? { providerCode: row.provider_code } : {}),
    observedAt: Number(row.observed_ms), outcome: row.outcome, httpStatus: row.http_status,
  }));
}
