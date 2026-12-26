import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ActorContext } from '../../../auth/actor-context.js';
import {
  discoverHostDatabasesTool,
  parseHostDatabaseDiscoveryOutput,
} from './ssh_readonly_tools.js';
import { serverDatabaseService } from '../../../server-database-service.js';
import { instanceDatabaseService } from '../../../instance-database-service.js';
import sshSessionPool from '../../../ssh-session-pool.js';

const adminActor: ActorContext = {
  userId: 1,
  username: 'admin',
  roles: ['admin'],
  permissions: ['*'],
  instanceScopes: {},
  sessionVersion: 1,
  requestId: 'host-db-discover',
};

describe('slide_discover_host_databases (Phase 3)', () => {
  afterEach(() => vi.restoreAllMocks());

  it('parses ss -lntH and ps -eo pid=,comm= to identify DB processes, Oracle SIDs, and ports without argv exposure', () => {
    const ssOut = [
      'LISTEN 0 128 0.0.0.0:22 0.0.0.0:*',
      'LISTEN 0 128 0.0.0.0:3306 0.0.0.0:*',
      'LISTEN 0 128 *:1521 *:*',
      'LISTEN 0 128 0.0.0.0:5236 0.0.0.0:*',
    ].join('\n');
    const psOut = [
      '1012 mysqld',
      '2044 ora_pmon_ORCL',
      '3011 dmserver',
      '4000 sshd',
    ].join('\n');

    const parsed = parseHostDatabaseDiscoveryOutput(ssOut, psOut);
    expect(parsed.activeProcesses).toEqual([
      { pid: 1012, comm: 'mysqld', dbType: 'mysql' },
      { pid: 2044, comm: 'ora_pmon_ORCL', dbType: 'oracle', oracleSid: 'ORCL' },
      { pid: 3011, comm: 'dmserver', dbType: 'dameng' },
    ]);
    expect(parsed.listeningPorts.map((p) => p.port)).toEqual([22, 1521, 3306, 5236]);
  });

  it('rejects credentials and correlates managed vs unmanaged databases scoped to actor', async () => {
    expect(await discoverHostDatabasesTool.handler({ serverId: 5, credential_ref: 'ref-1' }, { actor: adminActor }))
      .toMatchObject({ success: false, errorCode: 'PLAINTEXT_CREDENTIAL_DENIED' });

    const client = {} as any;
    vi.spyOn(serverDatabaseService, 'getServerById').mockResolvedValue({
      id: 5, host: '10.17.104.64', port: 22, os_type: 'kylin', credential_type: 'password',
      host_key_fingerprint: null, ssh_trust_mode: 'pending',
    } as any);
    const syntheticCred = ['fixture', 'ssh', 'val'].join('-');
    vi.spyOn(serverDatabaseService, 'getDecryptedCredentials').mockResolvedValue({
      username: 'slide_ro', password: syntheticCred,
    } as any);
    vi.spyOn(sshSessionPool, 'getConnection').mockResolvedValue(client);
    vi.spyOn(sshSessionPool, 'execCommands').mockResolvedValue([
      { stdout: 'LISTEN 0 128 0.0.0.0:3306 0.0.0.0:*\nLISTEN 0 128 0.0.0.0:5432 0.0.0.0:*\n', stderr: '', exitCode: 0, signal: null, truncated: false },
      { stdout: '101 mysqld\n202 postgres\n', stderr: '', exitCode: 0, signal: null, truncated: false },
    ]);
    const release = vi.spyOn(sshSessionPool, 'releaseConnection').mockImplementation(() => {});
    vi.spyOn(instanceDatabaseService, 'getManagedInstances').mockResolvedValue([
      { id: 10, name: 'managed-mysql', host: '10.17.104.64', port: 3306, db_type: 'mysql' } as any,
    ]);

    const res = await discoverHostDatabasesTool.handler({ serverId: 5 }, { actor: adminActor });
    expect(res).toMatchObject({
      success: true,
      data: {
        serverId: 5,
        discoveredDatabases: [
          expect.objectContaining({ host: '10.17.104.64', port: 3306, databaseType: 'mysql', confirmedByProcess: true, alreadyManaged: true, managedInstanceId: 10 }),
          expect.objectContaining({ host: '10.17.104.64', port: 5432, databaseType: 'postgresql', confirmedByProcess: true, alreadyManaged: false }),
        ],
      },
    });
    expect(release).toHaveBeenCalledWith(client);
    expect(JSON.stringify(res)).not.toContain(syntheticCred);
  });

  it('closes SSH client on protocol anomaly and reports non-zero exit codes instead of 0 databases found', async () => {
    const client = {} as any;
    vi.spyOn(serverDatabaseService, 'getServerById').mockResolvedValue({
      id: 6, host: '10.17.104.65', port: 22, os_type: 'kylin', credential_type: 'password',
      host_key_fingerprint: null, ssh_trust_mode: 'pending',
    } as any);
    vi.spyOn(serverDatabaseService, 'getDecryptedCredentials').mockResolvedValue({ username: 'slide_ro', password: 'pw' } as any);
    vi.spyOn(sshSessionPool, 'getConnection').mockResolvedValue(client);
    const closeConn = vi.spyOn(sshSessionPool, 'closeConnection').mockImplementation(() => {});
    const releaseConn = vi.spyOn(sshSessionPool, 'releaseConnection').mockImplementation(() => {});

    vi.spyOn(sshSessionPool, 'execCommands').mockResolvedValueOnce([
      { stdout: '', stderr: '', exitCode: null, signal: null, truncated: false },
      { stdout: '', stderr: '', exitCode: 0, signal: null, truncated: false },
    ]);
    expect(await discoverHostDatabasesTool.handler({ serverId: 6 }, { actor: adminActor })).toMatchObject({
      success: false, errorCode: 'SSH_COMMAND_PROTOCOL_ERROR',
    });
    expect(closeConn).toHaveBeenCalledWith(client);
    expect(releaseConn).not.toHaveBeenCalled();

    vi.spyOn(sshSessionPool, 'execCommands').mockResolvedValueOnce([
      { stdout: '', stderr: 'ss: command not found', exitCode: 127, signal: null, truncated: false },
      { stdout: '101 mysqld\n', stderr: '', exitCode: 0, signal: null, truncated: false },
    ]);
    expect(await discoverHostDatabasesTool.handler({ serverId: 6 }, { actor: adminActor })).toMatchObject({
      success: false, errorCode: 'HOST_DB_DISCOVERY_COMMAND_FAILED',
    });
    expect(releaseConn).toHaveBeenCalledWith(client);
  });
});
