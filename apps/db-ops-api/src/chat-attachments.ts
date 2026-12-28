import { randomUUID } from 'node:crypto';
import type { AttachmentSource } from '@slide/agent-core';

export const ALLOWED_CHAT_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const);
export type AllowedChatImageMime = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';

export const MAX_CHAT_IMAGE_BYTES = 5 * 1024 * 1024;
export const MAX_CHAT_ATTACHMENTS_PER_MESSAGE = 4;
const DEFAULT_IMAGE_TOKEN_COST = 1600;
const DEFAULT_TTL_MS = 2 * 60 * 60_000;
const MAX_TOTAL_STORE_BYTES = 100 * 1024 * 1024;
const MAX_BYTES_PER_ACTOR = 24 * 1024 * 1024;
const MAX_ATTACHMENTS_PER_ACTOR = 32;
const MAX_BASE64_INPUT_CHARS = Math.ceil((MAX_CHAT_IMAGE_BYTES * 4) / 3) + 1024;
const ATTACHMENT_ID_PATTERN = /^att_[A-Za-z0-9_-]{8,128}$/;

export interface StoredChatAttachmentMeta {
  attachmentId: string;
  mimeType: AllowedChatImageMime;
  bytes: number;
  tokens: number;
  filename?: string;
  expiresAt: number;
}

interface StoredChatAttachment extends StoredChatAttachmentMeta {
  actorId: number;
  storedBytes: number;
  dataUrl: string;
}

/** Validates actual image magic bytes so forged MIME headers are rejected. */
export function detectImageMimeFromMagicBytes(buf: Buffer): AllowedChatImageMime | null {
  if (buf.length < 12) return null;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
    && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a) {
    return 'image/png';
  }
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg';
  }
  // GIF: GIF87a or GIF89a
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38
    && (buf[4] === 0x37 || buf[4] === 0x39) && buf[5] === 0x61) {
    return 'image/gif';
  }
  // WebP: RIFF....WEBP
  if (buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46
    && buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50) {
    return 'image/webp';
  }
  return null;
}

export class ChatAttachmentError extends Error {
  constructor(
    public readonly code: 'ATTACHMENT_INVALID' | 'ATTACHMENT_TOO_LARGE' | 'ATTACHMENT_UNSUPPORTED_MIME' | 'ATTACHMENT_UNAVAILABLE',
    message: string,
  ) {
    super(message);
    this.name = 'ChatAttachmentError';
  }
}

export class ChatAttachmentStore {
  private readonly items = new Map<string, StoredChatAttachment>();
  private totalBytes = 0;

  constructor(private readonly options: { ttlMs?: number; maxTotalBytes?: number; maxPerActor?: number; maxBytesPerActor?: number } = {}) {}

  private ttlMs(): number { return this.options.ttlMs ?? DEFAULT_TTL_MS; }
  private maxTotalBytes(): number { return this.options.maxTotalBytes ?? MAX_TOTAL_STORE_BYTES; }
  private maxPerActor(): number { return this.options.maxPerActor ?? MAX_ATTACHMENTS_PER_ACTOR; }
  private maxBytesPerActor(): number { return this.options.maxBytesPerActor ?? Math.min(MAX_BYTES_PER_ACTOR, this.maxTotalBytes()); }

  private pruneExpired(now = Date.now()): void {
    for (const [id, item] of this.items) {
      if (item.expiresAt <= now) {
        this.totalBytes = Math.max(0, this.totalBytes - item.storedBytes);
        this.items.delete(id);
      }
    }
  }

  private evictIfNeeded(actorId: number, incomingStoredBytes: number): void {
    const actorIds: string[] = [];
    let actorBytes = 0;
    for (const [id, item] of this.items) {
      if (item.actorId === actorId) {
        actorIds.push(id);
        actorBytes += item.storedBytes;
      }
    }
    while (actorIds.length >= this.maxPerActor() || (actorIds.length > 0 && actorBytes + incomingStoredBytes > this.maxBytesPerActor())) {
      const oldest = actorIds.shift()!;
      const item = this.items.get(oldest);
      if (item) {
        this.totalBytes = Math.max(0, this.totalBytes - item.storedBytes);
        actorBytes = Math.max(0, actorBytes - item.storedBytes);
        this.items.delete(oldest);
      }
    }
    while (this.items.size > 0 && this.totalBytes + incomingStoredBytes > this.maxTotalBytes()) {
      const oldestKey = this.items.keys().next().value!;
      const item = this.items.get(oldestKey)!;
      this.totalBytes = Math.max(0, this.totalBytes - item.storedBytes);
      this.items.delete(oldestKey);
    }
  }

  saveBase64Image(input: {
    actorId: number;
    mimeType: string;
    dataBase64: string;
    filename?: string;
    now?: number;
  }): StoredChatAttachmentMeta {
    if (!Number.isSafeInteger(input.actorId) || input.actorId <= 0) {
      throw new ChatAttachmentError('ATTACHMENT_INVALID', '无效的用户身份');
    }
    const claimedMime = input.mimeType.trim().toLowerCase();
    if (!ALLOWED_CHAT_IMAGE_MIMES.has(claimedMime as AllowedChatImageMime)) {
      throw new ChatAttachmentError('ATTACHMENT_UNSUPPORTED_MIME', '仅支持 PNG、JPEG、WebP、GIF 格式的图片');
    }
    if (input.dataBase64.length > MAX_BASE64_INPUT_CHARS) {
      throw new ChatAttachmentError('ATTACHMENT_TOO_LARGE', `单张图片不能超过 ${Math.round(MAX_CHAT_IMAGE_BYTES / (1024 * 1024))} MB`);
    }
    const cleaned = input.dataBase64.replace(/\s+/g, '');
    if (!cleaned || cleaned.length % 4 === 1 || !/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned)) {
      throw new ChatAttachmentError('ATTACHMENT_INVALID', '图片 Base64 数据格式无效');
    }
    const approxBytes = Math.floor((cleaned.length * 3) / 4);
    if (approxBytes > MAX_CHAT_IMAGE_BYTES + 16) {
      throw new ChatAttachmentError('ATTACHMENT_TOO_LARGE', `单张图片不能超过 ${Math.round(MAX_CHAT_IMAGE_BYTES / (1024 * 1024))} MB`);
    }
    const buf = Buffer.from(cleaned, 'base64');
    if (buf.length === 0 || buf.length > MAX_CHAT_IMAGE_BYTES) {
      throw new ChatAttachmentError('ATTACHMENT_TOO_LARGE', `单张图片不能超过 ${Math.round(MAX_CHAT_IMAGE_BYTES / (1024 * 1024))} MB`);
    }
    const detectedMime = detectImageMimeFromMagicBytes(buf);
    if (!detectedMime || detectedMime !== claimedMime) {
      throw new ChatAttachmentError('ATTACHMENT_UNSUPPORTED_MIME', '图片文件头校验失败，请确认上传的是有效的 PNG/JPEG/WebP/GIF 图片');
    }
    const dataUrl = `data:${detectedMime};base64,${buf.toString('base64')}`;
    const storedBytes = Buffer.byteLength(dataUrl, 'utf8');
    const now = input.now ?? Date.now();
    this.pruneExpired(now);
    this.evictIfNeeded(input.actorId, storedBytes);

    const attachmentId = `att_${randomUUID().replace(/-/g, '')}`;
    const safeFilename = typeof input.filename === 'string'
      ? input.filename.replace(/[\r\n\0/\\]/g, '').trim().slice(0, 128) || undefined
      : undefined;
    const record: StoredChatAttachment = {
      attachmentId,
      actorId: input.actorId,
      mimeType: detectedMime,
      bytes: buf.length,
      storedBytes,
      tokens: DEFAULT_IMAGE_TOKEN_COST,
      filename: safeFilename,
      expiresAt: now + this.ttlMs(),
      dataUrl,
    };
    this.items.set(attachmentId, record);
    this.totalBytes += storedBytes;
    return {
      attachmentId: record.attachmentId,
      mimeType: record.mimeType,
      bytes: record.bytes,
      tokens: record.tokens,
      ...(record.filename ? { filename: record.filename } : {}),
      expiresAt: record.expiresAt,
    };
  }

  /**
   * Resolves attachment references strictly owned by `actorId` (default-deny across actors).
   */
  resolveForActor(
    actorId: number,
    refs: ReadonlyArray<{ attachmentId: string; filename?: string }>,
    now = Date.now(),
  ): Array<{ meta: StoredChatAttachmentMeta; source: AttachmentSource }> {
    if (refs.length > MAX_CHAT_ATTACHMENTS_PER_MESSAGE) {
      throw new ChatAttachmentError('ATTACHMENT_INVALID', `单条消息最多附加 ${MAX_CHAT_ATTACHMENTS_PER_MESSAGE} 张图片`);
    }
    this.pruneExpired(now);
    const out: Array<{ meta: StoredChatAttachmentMeta; source: AttachmentSource }> = [];
    const seen = new Set<string>();
    for (const ref of refs) {
      const id = typeof ref?.attachmentId === 'string' ? ref.attachmentId.trim() : '';
      if (!id || !ATTACHMENT_ID_PATTERN.test(id)) {
        throw new ChatAttachmentError('ATTACHMENT_INVALID', '图片附件标识格式无效');
      }
      if (seen.has(id)) continue;
      seen.add(id);
      const stored = this.items.get(id);
      if (!stored || stored.actorId !== actorId) {
        throw new ChatAttachmentError('ATTACHMENT_UNAVAILABLE', '图片附件已过期或不存在，请重新上传后再发送');
      }
      // Refresh LRU position
      this.items.delete(id);
      this.items.set(id, stored);
      out.push({
        meta: {
          attachmentId: stored.attachmentId,
          mimeType: stored.mimeType,
          bytes: stored.bytes,
          tokens: stored.tokens,
          ...(stored.filename ? { filename: stored.filename } : {}),
          expiresAt: stored.expiresAt,
        },
        source: {
          kind: 'image',
          reference: stored.dataUrl,
          mimeType: stored.mimeType,
          bytes: stored.bytes,
          tokens: stored.tokens,
          available: true,
        },
      });
    }
    return out;
  }
}

export const chatAttachmentStore = new ChatAttachmentStore();
