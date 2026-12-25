import 'dotenv/config';
import mysql from 'mysql2/promise';
import * as crypto from 'crypto';
import { requireEncryptionKey } from './config/security-config.js';

interface DbConfig { host: string; port: number; user: string; password: string; database: string; }

class DbConnectionManager {
  private pool: mysql.Pool | null = null;
  private config: DbConfig | null = null;
  private connected = false;
  private initializing: Promise<boolean> | null = null;

  async initialize(config?: DbConfig): Promise<boolean> {
    if (this.pool && this.connected) return true;
    if (this.initializing) return this.initializing;
    let attempt!: Promise<boolean>;
    attempt = this.open(config).finally(() => { if (this.initializing === attempt) this.initializing = null; });
    this.initializing = attempt;
    return attempt;
  }

  private async open(config?: DbConfig): Promise<boolean> {
    const dbConfig = config || {
      host: process.env.DB_HOST || 'localhost', port: parseInt(process.env.DB_PORT || '3306'),
      user: process.env.DB_USER || 'root', password: process.env.DB_PASSWORD || '', database: process.env.DB_NAME || 'db_ops_ai',
    };
    this.config = dbConfig;
    if (this.pool && !this.connected) { const stale = this.pool; this.pool = null; await this.endPool(stale); }

    let created: mysql.Pool | null = null, held: mysql.PoolConnection | null = null, ready = false;
    try {
      created = mysql.createPool({
        ...dbConfig, connectionLimit: 10, waitForConnections: true, connectTimeout: 3_000, queueLimit: 100,
        charset: 'utf8mb4', timezone: 'Z', decimalNumbers: true,
      });
      this.pool = created;
      created.on('connection', conn => {
        (conn as any).query("SET time_zone = '+00:00'", (err: unknown) => { if (err) console.error('Failed to set MySQL session timezone:', err); });
      });
      held = await created.getConnection();
      await held.query("SET time_zone = '+00:00'");
      await held.ping();
      ready = true;
    } catch (err) { console.error('❌ 系统数据库连接失败:', err); ready = false; }
    finally {
      if (held) { try { held.release(); } catch (err) { console.error('释放初始化连接失败:', err); ready = false; } }
      if (created && !(ready && this.pool === created)) {
        if (this.pool === created) this.pool = null;
        await this.endPool(created);
      }
    }
    this.connected = ready && this.pool === created && created !== null;
    if (this.connected) console.log(`✅ 系统数据库连接成功：${dbConfig.host}:${dbConfig.port}/${dbConfig.database}`);
    return this.connected;
  }

  private async endPool(pool: mysql.Pool): Promise<void> {
    try { await pool.end(); } catch (err) { console.error('关闭失败连接池失败:', err); }
  }

  getPool(): mysql.Pool | null { return this.pool; }
  isConnected(): boolean { return this.connected && this.pool !== null; }

  async query<T = any>(sql: string, values?: any[]): Promise<T> {
    if (!this.pool) throw new Error('数据库未连接');
    const [rows] = await this.pool.execute(sql, values);
    return rows as T;
  }

  async close(): Promise<void> {
    const pool = this.pool;
    if (!pool) return;
    this.pool = null; this.connected = false;
    await pool.end();
  }
}

export const dbConnection = new DbConnectionManager();

function parseV2EncryptionKey(value: string): Buffer {
  if (/^[0-9a-fA-F]{64}$/.test(value)) return Buffer.from(value, 'hex');
  if (/^[A-Za-z0-9+/]{43}=$/.test(value)) { const dec = Buffer.from(value, 'base64'); if (dec.length === 32) return dec; }
  const utf8 = Buffer.from(value, 'utf8');
  if (utf8.length === 32) return utf8;
  throw new Error('ENCRYPTION_KEY 必须是 32 字节 UTF-8、64 位 hex 或 32 字节 base64');
}

export function encryptData(data: string, key?: string): string {
  const keyBytes = parseV2EncryptionKey(requireEncryptionKey(key));
  const nonce = crypto.randomBytes(12), cipher = crypto.createCipheriv('aes-256-gcm', keyBytes, nonce);
  const encrypted = Buffer.concat([cipher.update(data, 'utf8'), cipher.final()]);
  const keyId = crypto.createHash('sha256').update(keyBytes).digest('hex').slice(0, 12);
  return ['v2', keyId, nonce.toString('hex'), cipher.getAuthTag().toString('hex'), encrypted.toString('hex')].join(':');
}

export function decryptData(encrypted: string, key?: string): string {
  const decryptKey = requireEncryptionKey(key);
  if (encrypted.startsWith('v2:')) {
    const parts = encrypted.split(':');
    if (parts.length !== 5) throw new Error('无效的加密数据');
    const [, keyId, nonceHex, tagHex, cipherHex] = parts;
    const keyBytes = parseV2EncryptionKey(decryptKey);
    if (keyId !== crypto.createHash('sha256').update(keyBytes).digest('hex').slice(0, 12)) throw new Error('加密密钥版本不匹配');
    const decipher = crypto.createDecipheriv('aes-256-gcm', keyBytes, Buffer.from(nonceHex, 'hex'));
    decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
    return Buffer.concat([decipher.update(Buffer.from(cipherHex, 'hex')), decipher.final()]).toString('utf8');
  }
  const parts = encrypted.split(':');
  if (parts.length !== 2) throw new Error('无效的加密数据');
  const decipher = crypto.createDecipheriv('aes-256-cbc', Buffer.from(decryptKey.padEnd(32, '0').slice(0, 32)), Buffer.from(parts[0], 'hex'));
  return decipher.update(parts[1], 'hex', 'utf8') + decipher.final('utf8');
}

export const needsEncryptionMigration = (encrypted: string): boolean => !encrypted.startsWith('v2:');
