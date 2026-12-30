import { randomInt } from 'node:crypto';
import type { Client } from 'ssh2';
import { inventoryMutations } from './monitoring/hertzbeat/inventory-mutations.js';
import { credentialReferenceService } from './security/credential-reference-service.js';
import { authorizeServerTarget } from './security/server-target-policy.js';
import { createCredentialSshHostVerifier, effectiveKeySshTrustMode } from './security/ssh-host-key.js';
import { recordSshTrustRequest } from './security/ssh-trust-audit.js';
import { serverDatabaseService } from './server-database-service.js';
import { normalizeServerOs, type SupportedServerOs } from './server-os-profile.js';
import sshSessionPool, { type ExecCommandOptions, type ExecCommandResult } from './ssh-session-pool.js';

const BOOTSTRAP_USERNAME_RE = /^[a-zA-Z0-9._-]{1,64}$/;
const READONLY_USERNAME_RE = /^[a-z_][a-z0-9_-]{1,31}$/;
const MANAGED_READONLY_GECOS = 'slide-readonly-managed';
const RESERVED_PRIVILEGED_USERNAMES = new Set([
  'root', 'toor', 'admin', 'administrator', 'sudo', 'wheel', 'daemon', 'bin', 'sys',
  'sync', 'games', 'man', 'lp', 'mail', 'news', 'uucp', 'proxy', 'www-data',
  'backup', 'list', 'irc', 'nobody', 'systemd-network', 'systemd-resolve',
  'sshd', 'polkitd', 'postfix', 'dbus', 'mysql', 'postgres', 'oracle', 'dmdba',
  'mongod', 'mongodb', 'elasticsearch',
  'kylin', 'centos', 'ubuntu', 'debian', 'rocky', 'almalinux', 'openeuler', 'anolis',
  'secadm', 'auditadm', 'sysadm', 'cloud-user', 'ec2-user', 'azureuser', 'opc', 'ecs-user',
  'adm', 'operator', 'shutdown', 'halt', 'ftp', 'chrony', 'tss', 'rpc',
  'nginx', 'apache', 'redis', 'docker', 'libvirt',
]);
const PRIVILEGED_OS_GROUPS = new Set([
  'root', 'wheel', 'sudo', 'admin', 'adm', 'docker', 'lxd', 'libvirt',
  'disk', 'shadow', 'secadm', 'auditadm', 'sysadm',
]);

const PASSWORD_UPPER = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const PASSWORD_LOWER = 'abcdefghijkmnopqrstuvwxyz';
const PASSWORD_DIGITS = '23456789';
const PASSWORD_SYMBOLS = '!@#%^-_=+';
const PASSWORD_ALL = PASSWORD_UPPER + PASSWORD_LOWER + PASSWORD_DIGITS + PASSWORD_SYMBOLS;

export interface BootstrapServerReadonlyUserInput {
  host: string;
  port: number;
  bootstrapUsername: string;
  bootstrapAuthType: 'password' | 'key';
  credentialRef?: string;
  bootstrapSecret?: string;
  readonlyUsername: string;
  osType?: string;
  label?: string;
  environment?: 'development' | 'testing' | 'staging' | 'production';
  hostKeyFingerprint?: string;
  sshTrustMode?: 'pinned' | 'insecure' | 'pending';
  hertzbeatCollectionInterval?: number;
  hertzbeatMonitorHost?: string;
  hertzbeatMonitorPort?: number;
  actorUserId: number;
  toolName: string;
}

export interface BootstrapServerReadonlyUserResult {
  success: boolean;
  errorCode?: string;
  error?: string;
  credentialConsumed?: boolean | 'unknown';
  serverId?: number;
  existingServerId?: number;
  host: string;
  port: number;
  osType?: SupportedServerOs;
  readonlyUsername: string;
  userCreated?: boolean;
  sshVerified?: boolean;
  hertzbeat?: { synced: boolean; syncStatus: string; monitorId?: number; warning?: string };
}

export interface ServerBootstrapDeps {
  authorizeTarget?: typeof authorizeServerTarget;
  findExistingServer?: (host: string, port: number) => Promise<{ id: number } | null>;
  consumeCredential?: (ref: string, ownerId: number, toolName: string) => Promise<string | null>;
  sshPool?: {
    getConnection: (
      host: string,
      port: number,
      username: string,
      credentialType: string,
      credentialValue: string,
      hostKeyFingerprint?: string | null,
      sshTrustMode?: string | null,
    ) => Promise<Client>;
    execCommands: (client: Client, commands: string[], options?: ExecCommandOptions) => Promise<ExecCommandResult[]>;
    closeConnection: (client: Client) => void;
  };
  createServer?: typeof inventoryMutations.createServer;
  generatePassword?: () => string;
  recordSshTrust?: typeof recordSshTrustRequest;
}

export interface BootstrapTargetPrevalidationInput {
  host: string;
  port: number;
  bootstrapUsername: string;
  bootstrapAuthType: 'password' | 'key';
  readonlyUsername: string;
  osType?: string;
  hostKeyFingerprint?: string;
  sshTrustMode?: 'pinned' | 'insecure' | 'pending';
}

export interface BootstrapTargetPrevalidationResult {
  ok: boolean;
  canonicalHost?: string;
  explicitOs?: SupportedServerOs;
  existingServerId?: number;
  errorCode?: string;
  error?: string;
}

/**
 * Validates OS profile, SSH host-key trust policy, server target policy, and
 * existing inventory occupancy BEFORE consuming any single-use `credential_ref`.
 */
export async function prevalidateBootstrapTarget(
  input: BootstrapTargetPrevalidationInput,
  deps: Pick<ServerBootstrapDeps, 'authorizeTarget' | 'findExistingServer'> & { allowExisting?: boolean } = {},
): Promise<BootstrapTargetPrevalidationResult> {
  const host = input.host.trim();
  const port = input.port;
  const bootstrapUsername = input.bootstrapUsername.trim();
  const readonlyUsername = input.readonlyUsername.trim();

  if (!validateBootstrapUsername(bootstrapUsername)) {
    return { ok: false, errorCode: 'INVALID_ARGUMENTS', error: 'bootstrap_username 格式无效' };
  }
  if (!validateReadonlyUsername(readonlyUsername)) {
    return {
      ok: false,
      errorCode: 'INVALID_ARGUMENTS',
      error: 'readonly_username 必须为 2-32 位小写字母/数字/下划线/短横线，且不得为 root 或系统特权用户名',
    };
  }
  let explicitOs: SupportedServerOs | undefined;
  if (input.osType !== undefined) {
    const normalized = normalizeServerOs(input.osType);
    if (!normalized) {
      return {
        ok: false,
        errorCode: 'HOST_OS_UNSUPPORTED',
        error: 'os_type 仅支持 kylin、rhel、centos、ubuntu、debian、rocky、almalinux、openeuler 或 anolis',
      };
    }
    explicitOs = normalized;
  }

  if (input.sshTrustMode === 'pending') {
    return {
      ok: false,
      errorCode: 'SSH_TRUST_CONFIRMATION_REQUIRED',
      error: 'ssh_trust_mode=pending 时无法使用高权引导凭据建立 SSH 连接，请提供已核验的 host_key_fingerprint（pinned）或显式指定 insecure',
    };
  }
  if (input.sshTrustMode === 'pinned' && (!input.hostKeyFingerprint || !input.hostKeyFingerprint.trim())) {
    return {
      ok: false,
      errorCode: 'SSH_HOST_KEY_FINGERPRINT_REQUIRED',
      error: 'ssh_trust_mode=pinned 时必须提供合法的 SHA256:... host_key_fingerprint',
    };
  }
  try {
    createCredentialSshHostVerifier(input.bootstrapAuthType, input.hostKeyFingerprint, input.sshTrustMode);
  } catch (error) {
    const code = error instanceof Error && /^[A-Z0-9_]+$/.test(error.message) ? error.message : 'SSH_TRUST_MODE_INVALID';
    return { ok: false, errorCode: code, error: `SSH 主机密钥信任配置无效：${code}` };
  }

  const authorizeTarget = deps.authorizeTarget ?? authorizeServerTarget;
  let canonicalHost = host;
  try {
    const authorized = await authorizeTarget({ host, port }) as { hostname?: string; host?: string; address?: string } | undefined;
    if (authorized && typeof authorized.hostname === 'string' && authorized.hostname.trim()) {
      canonicalHost = authorized.hostname.trim();
    } else if (authorized && typeof authorized.host === 'string' && authorized.host.trim()) {
      canonicalHost = authorized.host.trim();
    }
  } catch (error) {
    const code = error instanceof Error && /^[A-Z0-9_]+$/.test(error.message) ? error.message : 'SERVER_TARGET_DENIED';
    return { ok: false, errorCode: code, error: `目标主机未通过地址策略校验：${code}` };
  }

  const findExistingServer = deps.findExistingServer ?? defaultFindExistingServer;
  try {
    const existing = (await findExistingServer(canonicalHost, port))
      ?? (canonicalHost.toLowerCase() !== host.toLowerCase() ? await findExistingServer(host, port) : null);
    if (existing) {
      if (deps.allowExisting) return { ok: true, canonicalHost, explicitOs, existingServerId: existing.id };
      return {
        ok: false,
        errorCode: 'SERVER_EXISTS',
        error: `该地址和端口已被服务器 (ID: ${existing.id}) 纳管`,
        existingServerId: existing.id,
      };
    }
  } catch {
    return { ok: false, errorCode: 'SERVER_LOOKUP_UNAVAILABLE', error: '无法核对服务器列表，已中止引导' };
  }

  return { ok: true, canonicalHost, explicitOs };
}

export function validateBootstrapUsername(value: unknown): value is string {
  return typeof value === 'string' && BOOTSTRAP_USERNAME_RE.test(value.trim());
}

export function validateReadonlyUsername(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!READONLY_USERNAME_RE.test(trimmed)) return false;
  return !RESERVED_PRIVILEGED_USERNAMES.has(trimmed.toLowerCase());
}

/** Generate a 24-character PAM-friendly random password free of colons, quotes, or whitespace. */
export function generateStrongReadonlyPassword(length = 24): string {
  const effectiveLen = Math.max(16, Math.min(length, 48));
  const pick = (charset: string): string => charset[randomInt(charset.length)]!;
  const chars = [
    pick(PASSWORD_UPPER),
    pick(PASSWORD_LOWER),
    pick(PASSWORD_DIGITS),
    pick(PASSWORD_SYMBOLS),
  ];
  while (chars.length < effectiveLen) {
    chars.push(pick(PASSWORD_ALL));
  }
  for (let i = chars.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j]!, chars[i]!];
  }
  return chars.join('');
}

/** Deterministically parse `/etc/os-release` into a Slide-supported server OS profile. */
export function detectSupportedOsFromOsRelease(content: string): SupportedServerOs | null {
  if (!content || typeof content !== 'string') return null;
  const fields: Record<string, string> = {};
  for (const line of content.split(/\r?\n/)) {
    const match = /^([A-Z_]+)=(.*)$/.exec(line.trim());
    if (!match) continue;
    fields[match[1]] = match[2].replace(/^['"]|['"]$/g, '').trim().toLowerCase();
  }
  const primary = `${fields.ID ?? ''} ${fields.NAME ?? ''} ${fields.PRETTY_NAME ?? ''}`;
  const combined = `${primary} ${fields.ID_LIKE ?? ''}`;
  if (/\bkylin\b/.test(combined)) return 'kylin';
  if (/\bopeneuler\b/.test(primary)) return 'openeuler';
  if (/\banolis\b/.test(primary)) return 'anolis';
  if (/\brocky\b/.test(primary)) return 'rocky';
  if (/\balmalinux\b|\balma\s+linux\b/.test(primary)) return 'almalinux';
  if (/\bubuntu\b/.test(primary)) return 'ubuntu';
  if (/\bdebian\b/.test(primary)) return 'debian';
  if (/\bcentos\b/.test(combined)) return 'centos';
  if (/\brhel\b|red hat enterprise linux/.test(combined)) return 'rhel';
  if (/\bubuntu\b/.test(combined)) return 'ubuntu';
  if (/\bdebian\b/.test(combined)) return 'debian';
  return null;
}

async function defaultFindExistingServer(host: string, port: number): Promise<{ id: number } | null> {
  const servers = await serverDatabaseService.getAllServers({ strict: true });
  const normalizedHost = host.trim().toLowerCase();
  const found = servers.find(
    (item) => item.host.trim().toLowerCase() === normalizedHost && Number(item.port) === port,
  );
  return found ? { id: found.id } : null;
}

export async function bootstrapServerReadonlyUser(
  input: BootstrapServerReadonlyUserInput,
  deps: ServerBootstrapDeps = {},
): Promise<BootstrapServerReadonlyUserResult> {
  const host = input.host.trim();
  const port = input.port;
  const bootstrapUsername = input.bootstrapUsername.trim();
  const readonlyUsername = input.readonlyUsername.trim();

  const precheck = await prevalidateBootstrapTarget(input, deps);
  if (!precheck.ok) {
    return {
      success: false,
      errorCode: precheck.errorCode,
      error: precheck.error,
      ...(precheck.existingServerId !== undefined ? { existingServerId: precheck.existingServerId } : {}),
      host,
      port,
      readonlyUsername,
      credentialConsumed: false,
    };
  }
  const explicitOs = precheck.explicitOs;
  const canonicalHost = precheck.canonicalHost ?? host;

  if (input.bootstrapAuthType === 'key' && effectiveKeySshTrustMode(input.sshTrustMode, input.hostKeyFingerprint) === 'insecure') {
    const recordTrust = deps.recordSshTrust ?? recordSshTrustRequest;
    try {
      await recordTrust(input.actorUserId, 'server_bootstrap', canonicalHost, 'insecure');
    } catch {
      return {
        success: false,
        errorCode: 'SSH_TRUST_AUDIT_UNAVAILABLE',
        error: '无法记录不安全 SSH 主机密钥信任审计，已中止引导',
        host,
        port,
        readonlyUsername,
        credentialConsumed: false,
      };
    }
  }

  // Resolve temporary bootstrap credential (either direct in-memory secret or single-use credential_ref).
  const hasDirectSecret = typeof input.bootstrapSecret === 'string';
  let bootstrapSecret: string | null;
  let credentialConsumed: boolean = false;
  if (hasDirectSecret) {
    bootstrapSecret = input.bootstrapSecret!;
    if (!bootstrapSecret.trim()) {
      return { success: false, errorCode: 'EMPTY_CREDENTIAL', error: '临时引导凭据不能为空', host, port, readonlyUsername, credentialConsumed: false };
    }
  } else {
    if (!input.credentialRef || !input.credentialRef.trim()) {
      return { success: false, errorCode: 'INVALID_ARGUMENTS', error: '必须提供临时引导凭据（credential_ref 或在开启直传凭据模式时提供 password/private_key）', host, port, readonlyUsername, credentialConsumed: false };
    }
    const consumeCredential = deps.consumeCredential ?? ((ref, ownerId, toolName) => credentialReferenceService.consume(ref, ownerId, toolName));
    try {
      bootstrapSecret = await consumeCredential(input.credentialRef, input.actorUserId, input.toolName);
    } catch {
      return { success: false, errorCode: 'CREDENTIAL_REFERENCE_UNAVAILABLE', error: '凭据引用服务暂不可用', host, port, readonlyUsername, credentialConsumed: 'unknown' };
    }
    if (bootstrapSecret === null) {
      return { success: false, errorCode: 'INVALID_CREDENTIAL_REF', error: '凭据引用无效、已过期或已消费', host, port, readonlyUsername, credentialConsumed: 'unknown' };
    }
    credentialConsumed = true;
    if (!bootstrapSecret.trim()) {
      return { success: false, errorCode: 'EMPTY_CREDENTIAL', error: '临时引导凭据不能为空', host, port, readonlyUsername, credentialConsumed: true };
    }
  }

  const sshPool = deps.sshPool ?? sshSessionPool;
  const createServer = deps.createServer ?? inventoryMutations.createServer;
  const generatePassword = deps.generatePassword ?? generateStrongReadonlyPassword;

  let rootClient: Client | null = null;
  let verifyClient: Client | null = null;
  let generatedPassword: string | undefined;
  let resolvedOs: SupportedServerOs;
  let userCreated = false;

  try {
    try {
      rootClient = await sshPool.getConnection(
        host,
        port,
        bootstrapUsername,
        input.bootstrapAuthType,
        bootstrapSecret,
        input.hostKeyFingerprint,
        input.sshTrustMode,
      );
    } catch (error) {
      const code = error instanceof Error && /^[A-Z0-9_]+$/.test(error.message) ? error.message : 'SSH_BOOTSTRAP_CONNECT_FAILED';
      return { success: false, errorCode: code, error: `使用临时引导账号 SSH 登录 ${host}:${port} 失败（${code}）`, host, port, readonlyUsername, credentialConsumed };
    } finally {
      bootstrapSecret = null;
    }

    // Step 1: Detect / confirm OS before making any host change.
    let osRes: ExecCommandResult | undefined;
    try {
      [osRes] = await sshPool.execCommands(rootClient, ['LC_ALL=C LANG=C cat /etc/os-release'], { timeoutMs: 8_000, maxOutputBytes: 16 * 1024 });
    } catch (error) {
      const code = error instanceof Error && /^[A-Z0-9_]+$/.test(error.message) ? error.message : 'BOOTSTRAP_OS_DETECT_FAILED';
      return { success: false, errorCode: code, error: `读取目标主机操作系统信息失败（${code}）`, host, port, readonlyUsername, credentialConsumed };
    }
    const detectedOs = osRes?.exitCode === 0 ? detectSupportedOsFromOsRelease(osRes.stdout) : null;
    if (explicitOs) {
      resolvedOs = explicitOs;
    } else if (detectedOs) {
      resolvedOs = detectedOs;
    } else {
      return {
        success: false,
        errorCode: 'HOST_OS_UNSUPPORTED',
        error: '无法从 /etc/os-release 识别受支持的操作系统（支持 kylin、rhel、centos、ubuntu、debian、rocky、almalinux、openeuler、anolis）；可显式提供 os_type 后重试',
        host,
        port,
        readonlyUsername,
        credentialConsumed,
      };
    }

    // Step 2: Check whether readonlyUsername exists; refuse system/privileged or any non-Slide-managed existing account.
    let uidRes: ExecCommandResult | undefined;
    try {
      [uidRes] = await sshPool.execCommands(rootClient, [`LC_ALL=C LANG=C id -u '${readonlyUsername}' 2>/dev/null || true`], { timeoutMs: 8_000, maxOutputBytes: 4096 });
    } catch (error) {
      const code = error instanceof Error && /^[A-Z0-9_]+$/.test(error.message) ? error.message : 'BOOTSTRAP_USER_CHECK_FAILED';
      return { success: false, errorCode: code, error: `检查目标只读用户状态失败（${code}）`, host, port, osType: resolvedOs, readonlyUsername, credentialConsumed };
    }
    const existingUidText = (uidRes?.stdout ?? '').trim();
    if (existingUidText) {
      const existingUid = Number(existingUidText);
      if (!Number.isInteger(existingUid) || existingUid < 1000) {
        return {
          success: false,
          errorCode: 'READONLY_USER_PRIVILEGED',
          error: `目标账号 ${readonlyUsername} UID (${existingUidText}) 为特权或系统账号（<1000），拒绝接管为只读账号`,
          host,
          port,
          osType: resolvedOs,
          readonlyUsername,
          credentialConsumed,
        };
      }
      let passwdRes: ExecCommandResult | undefined;
      let groupsRes: ExecCommandResult | undefined;
      try {
        [passwdRes, groupsRes] = await sshPool.execCommands(
          rootClient,
          [`LC_ALL=C LANG=C getent passwd '${readonlyUsername}'`, `LC_ALL=C LANG=C id -Gn '${readonlyUsername}'`],
          { timeoutMs: 8_000, maxOutputBytes: 4096 },
        );
      } catch (error) {
        const code = error instanceof Error && /^[A-Z0-9_]+$/.test(error.message) ? error.message : 'BOOTSTRAP_USER_CHECK_FAILED';
        return { success: false, errorCode: code, error: `核验既有账号 ${readonlyUsername} 属性失败（${code}）`, host, port, osType: resolvedOs, readonlyUsername, credentialConsumed };
      }
      const passwdLine = (passwdRes?.stdout ?? '').trim().split(/\r?\n/)[0] ?? '';
      const gecos = passwdLine.split(':')[4]?.trim() ?? '';
      if (!passwdRes || passwdRes.exitCode !== 0 || gecos !== MANAGED_READONLY_GECOS) {
        return {
          success: false,
          errorCode: 'READONLY_USER_ALREADY_EXISTS',
          error: `目标主机已存在非 Slide 托管账号 ${readonlyUsername}，拒绝覆盖其密码或将其纳管为只读账号；请改用未占用的 readonly_username`,
          host,
          port,
          osType: resolvedOs,
          readonlyUsername,
          credentialConsumed,
        };
      }
      const groups = (groupsRes?.stdout ?? '').trim().split(/\s+/).filter(Boolean).map((g) => g.toLowerCase());
      if (!groupsRes || groupsRes.exitCode !== 0 || groups.some((g) => PRIVILEGED_OS_GROUPS.has(g))) {
        return {
          success: false,
          errorCode: 'READONLY_USER_PRIVILEGED',
          error: `目标账号 ${readonlyUsername} 属于特权用户组，拒绝作为只读账号纳管`,
          host,
          port,
          osType: resolvedOs,
          readonlyUsername,
          credentialConsumed,
        };
      }
    } else {
      let addRes: ExecCommandResult | undefined;
      try {
        [addRes] = await sshPool.execCommands(
          rootClient,
          [`LC_ALL=C LANG=C useradd -m -s /bin/bash -c '${MANAGED_READONLY_GECOS}' '${readonlyUsername}'`],
          { timeoutMs: 10_000, maxOutputBytes: 8192 },
        );
      } catch (error) {
        const code = error instanceof Error && /^[A-Z0-9_]+$/.test(error.message) ? error.message : 'BOOTSTRAP_USER_CREATE_FAILED';
        return { success: false, errorCode: code, error: `在 ${host} 上创建只读用户 ${readonlyUsername} 失败（${code}）`, host, port, osType: resolvedOs, readonlyUsername, credentialConsumed };
      }
      if (!addRes || addRes.exitCode !== 0) {
        return {
          success: false,
          errorCode: 'BOOTSTRAP_USER_CREATE_FAILED',
          error: `在 ${host} 上创建只读用户 ${readonlyUsername} 失败`,
          host,
          port,
          osType: resolvedOs,
          readonlyUsername,
          credentialConsumed,
        };
      }
      userCreated = true;
    }

    // Best-effort read-only journal access (never adds wheel/sudo).
    await sshPool.execCommands(
      rootClient,
      [`LC_ALL=C LANG=C getent group systemd-journal >/dev/null 2>&1 && usermod -aG systemd-journal '${readonlyUsername}' || true`],
      { timeoutMs: 8_000, maxOutputBytes: 4096 },
    ).catch(() => undefined);

    // Step 3: Set generated strong password via stdin (never in process argv).
    generatedPassword = generatePassword();
    let passRes: ExecCommandResult | undefined;
    try {
      [passRes] = await sshPool.execCommands(
        rootClient,
        ['LC_ALL=C LANG=C chpasswd'],
        { timeoutMs: 10_000, maxOutputBytes: 4096, stdin: `${readonlyUsername}:${generatedPassword}\n` },
      );
    } catch (error) {
      const code = error instanceof Error && /^[A-Z0-9_]+$/.test(error.message) ? error.message : 'BOOTSTRAP_PASSWORD_SET_FAILED';
      return {
        success: false,
        errorCode: code,
        error: `为只读用户 ${readonlyUsername} 设置随机强密码失败（${code}）`,
        host,
        port,
        osType: resolvedOs,
        readonlyUsername,
        userCreated,
        credentialConsumed,
      };
    }
    if (!passRes || passRes.exitCode !== 0) {
      return {
        success: false,
        errorCode: 'BOOTSTRAP_PASSWORD_SET_FAILED',
        error: `为只读用户 ${readonlyUsername} 设置随机强密码失败`,
        host,
        port,
        osType: resolvedOs,
        readonlyUsername,
        userCreated,
        credentialConsumed,
      };
    }

    // Immediately terminate high-privilege bootstrap SSH session (never return to pool).
    sshPool.closeConnection(rootClient);
    rootClient = null;

    // Step 4: Verify real SSH login as the new read-only user.
    try {
      verifyClient = await sshPool.getConnection(
        host,
        port,
        readonlyUsername,
        'password',
        generatedPassword,
        input.hostKeyFingerprint,
        input.sshTrustMode,
      );
      const [verifyRes] = await sshPool.execCommands(
        verifyClient,
        ['LC_ALL=C LANG=C id -u && LC_ALL=C LANG=C uname -s'],
        { timeoutMs: 8_000, maxOutputBytes: 4096 },
      );
      const lines = (verifyRes?.stdout ?? '').trim().split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      const verifiedUid = Number(lines[0]);
      if (!verifyRes || verifyRes.exitCode !== 0 || !Number.isInteger(verifiedUid) || verifiedUid <= 0) {
        return {
          success: false,
          errorCode: 'BOOTSTRAP_READONLY_VERIFY_FAILED',
          error: `只读用户 ${readonlyUsername} 创建后 SSH 回验未通过`,
          host,
          port,
          osType: resolvedOs,
          readonlyUsername,
          userCreated,
          sshVerified: false,
          credentialConsumed,
        };
      }
    } catch {
      return {
        success: false,
        errorCode: 'BOOTSTRAP_READONLY_VERIFY_FAILED',
        error: `无法使用新建只读用户 ${readonlyUsername} 建立 SSH 验证连接`,
        host,
        port,
        osType: resolvedOs,
        readonlyUsername,
        userCreated,
        sshVerified: false,
        credentialConsumed,
      };
    } finally {
      if (verifyClient) {
        sshPool.closeConnection(verifyClient);
        verifyClient = null;
      }
    }

    // Step 5: Register managed server with the generated read-only credentials & sync HertzBeat.
    let mutation: Awaited<ReturnType<typeof createServer>>;
    try {
      mutation = await createServer({
        body: {
          host,
          port,
          os_type: resolvedOs,
          credential_type: 'password',
          credential_username: readonlyUsername,
          credential_value: generatedPassword,
          ...(input.label ? { label: input.label } : {}),
          ...(input.environment ? { environment: input.environment } : {}),
          ...(input.hostKeyFingerprint ? { host_key_fingerprint: input.hostKeyFingerprint } : {}),
          ...(input.sshTrustMode ? { ssh_trust_mode: input.sshTrustMode } : {}),
          ...(input.hertzbeatCollectionInterval !== undefined ? { hertzbeat_collection_interval: input.hertzbeatCollectionInterval } : {}),
          ...(input.hertzbeatMonitorHost !== undefined ? { hertzbeat_monitor_host: input.hertzbeatMonitorHost } : {}),
          ...(input.hertzbeatMonitorPort !== undefined ? { hertzbeat_monitor_port: input.hertzbeatMonitorPort } : {}),
          created_by: input.actorUserId,
        },
        allowPendingCredentials: false,
        actorUserId: input.actorUserId,
      });
    } catch {
      return {
        success: false,
        errorCode: 'CREATE_SERVER_OUTCOME_UNKNOWN',
        error: `只读用户 ${readonlyUsername} 已创建并验证通过，但写入 Slide 资产库回执未知；请先调用 list_server_instances 核对后再操作`,
        host,
        port,
        osType: resolvedOs,
        readonlyUsername,
        userCreated,
        sshVerified: true,
        credentialConsumed,
      };
    }

    if (!mutation.success || !mutation.serverId) {
      return {
        success: false,
        errorCode: mutation.errorCode ?? 'CREATE_SERVER_FAILED',
        error: `只读用户 ${readonlyUsername} 已创建并验证通过，但写入 Slide 资产库失败`,
        existingServerId: mutation.existingServerId,
        host,
        port,
        osType: resolvedOs,
        readonlyUsername,
        userCreated,
        sshVerified: true,
        credentialConsumed,
      };
    }

    return {
      success: true,
      serverId: mutation.serverId,
      host,
      port,
      osType: resolvedOs,
      readonlyUsername,
      userCreated,
      sshVerified: true,
      hertzbeat: mutation.hertzbeat ?? { synced: false, syncStatus: 'none' },
      credentialConsumed,
    };
  } finally {
    bootstrapSecret = null;
    generatedPassword = undefined;
    if (rootClient) sshPool.closeConnection(rootClient);
    if (verifyClient) sshPool.closeConnection(verifyClient);
  }
}
