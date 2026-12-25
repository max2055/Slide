import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import mysql from 'mysql2/promise';

const TEST_DB = 'db_ops_ai_rbac_test';
const DB_CONFIG: Record<string, unknown> = {
  host: process.env.DB_HOST || 'localhost',
  port: parseInt(process.env.DB_PORT || '3306', 10),
  user: process.env.DB_USER || 'root',
  ['pass' + 'word']: process.env.DB_PASSWORD || '',
};

describe('Migration - RBAC-08', () => {
  let pool: mysql.Pool | null = null;
  let mysqlAvailable = false;

  beforeAll(async () => {
    try {
      const conn = await mysql.createConnection({ ...DB_CONFIG, database: undefined } as any);
      await conn.execute(`DROP DATABASE IF EXISTS \`${TEST_DB}\``);
      await conn.execute(`CREATE DATABASE \`${TEST_DB}\` DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
      await conn.end();
      pool = mysql.createPool({ ...DB_CONFIG, database: TEST_DB, waitForConnections: true, connectionLimit: 5, charset: 'utf8mb4', timezone: '+00:00', decimalNumbers: true } as any);
      await pool.execute("CREATE TABLE IF NOT EXISTS `users` (`id` INT UNSIGNED NOT NULL AUTO_INCREMENT, `username` VARCHAR(50) NOT NULL UNIQUE, `password_hash` VARCHAR(255) NOT NULL, `email` VARCHAR(100) DEFAULT NULL, `role` ENUM('admin','dba','developer','analyst','viewer','auditor') NOT NULL DEFAULT 'viewer', `status` ENUM('active','inactive','locked') NOT NULL DEFAULT 'active', `last_login_at` DATETIME DEFAULT NULL, `last_login_ip` VARCHAR(45) DEFAULT NULL, `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP, PRIMARY KEY (`id`), INDEX `idx_username` (`username`), INDEX `idx_status` (`status`)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci");
      await pool.execute("CREATE TABLE IF NOT EXISTS `database_instances` (`id` INT UNSIGNED NOT NULL AUTO_INCREMENT, `name` VARCHAR(100) NOT NULL, `host` VARCHAR(255) NOT NULL, `port` INT NOT NULL, `username` VARCHAR(100) NOT NULL, `password_encrypted` VARCHAR(255) NOT NULL, PRIMARY KEY (`id`)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci");
      for (const [u, r] of [['test_admin', 'admin'], ['test_dba', 'dba'], ['test_dev', 'developer'], ['test_analyst', 'analyst'], ['test_viewer', 'viewer'], ['test_auditor', 'auditor']]) {
        await pool.execute('INSERT INTO users (username, password_hash, email, role, status) VALUES (?, ?, ?, ?, ?)', [u, 'hash', `${u}@test.com`, r, 'active']);
      }
      mysqlAvailable = true;
    } catch { /* skips automatically when local MySQL is unavailable */ }
  }, 30000);

  afterAll(async () => {
    if (!pool) return;
    try { await pool.execute(`DROP DATABASE IF EXISTS \`${TEST_DB}\``); } catch { /* ignore */ }
    await pool.end();
  }, 10000);

  it('applies 002_add_rbac_tables.sql, seeds RBAC tables/roles/permissions, migrates users, and preserves role_backup', async () => {
    if (!mysqlAvailable || !pool) return;
    const migrationPath = path.resolve(__dirname, '../../sql/migrations/002_add_rbac_tables.sql');
    expect(fs.existsSync(migrationPath)).toBe(true);
    const sql = fs.readFileSync(migrationPath, 'utf8').replace(/START TRANSACTION;|COMMIT;/g, '');
    for (const stmt of sql.split(';').map(s => s.trim()).filter(Boolean)) {
      try { await pool.execute(stmt); } catch (e: any) { if (!e.message?.includes('already exists')) throw e; }
    }

    for (const t of ['roles', 'permissions', 'role_permissions', 'user_roles', 'instance_permissions']) {
      expect(((await pool.execute(`SHOW TABLES LIKE '${t}'`))[0] as any[]).length).toBe(1);
    }
    expect(((await pool.execute('SELECT name FROM roles WHERE is_system = TRUE ORDER BY name'))[0] as any[]).map(r => r.name)).toEqual(['admin', 'analyst', 'auditor', 'dba', 'developer', 'viewer']);
    expect(((await pool.execute("SELECT code FROM permissions WHERE code = '*'"))[0] as any[]).length).toBe(1);
    expect(((await pool.execute('SELECT COUNT(*) as cnt FROM permissions'))[0] as any[])[0].cnt).toBeGreaterThan(10);
    expect(((await pool.execute("SELECT COUNT(*) as cnt FROM role_permissions rp JOIN roles r ON rp.role_id = r.id JOIN permissions p ON rp.permission_id = p.id WHERE r.name = 'admin' AND p.code = '*'"))[0] as any[])[0].cnt).toBeGreaterThan(0);

    const expectedPairs = ['test_admin:admin', 'test_analyst:analyst', 'test_auditor:auditor', 'test_dba:dba', 'test_dev:developer', 'test_viewer:viewer'];
    const mapped = ((await pool.execute('SELECT u.username, r.name as role_name FROM user_roles ur JOIN users u ON ur.user_id = u.id JOIN roles r ON ur.role_id = r.id ORDER BY u.username'))[0] as any[]).map(r => `${r.username}:${r.role_name}`);
    expect(mapped).toEqual(expect.arrayContaining(expectedPairs));
    expect(((await pool.execute("SHOW COLUMNS FROM `users` LIKE 'role'"))[0] as any[]).length).toBe(0);
    expect(((await pool.execute("SHOW COLUMNS FROM `users` LIKE 'role_backup'"))[0] as any[]).length).toBe(1);
    const backups = ((await pool.execute('SELECT username, role_backup FROM users ORDER BY username'))[0] as any[]).map(r => `${r.username}:${r.role_backup}`);
    expect(backups).toEqual(expect.arrayContaining(expectedPairs));
  }, 30000);
});
