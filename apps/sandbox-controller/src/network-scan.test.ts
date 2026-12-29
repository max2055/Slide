import { describe, expect, it } from 'vitest';
import { buildDatabaseScanJob, parseDatabaseScanRequest } from './network-scan.js';

describe('database scan controller profile', () => {
  it('builds a fixed Nmap command and logical execution profile for common_databases, databases_and_ssh, and custom ports', () => {
    expect(buildDatabaseScanJob({ cidr: '10.17.12.0/24', profile: 'common_databases' })).toEqual({
      runtime: 'shell', networkMode: 'restricted', executionProfile: 'database-network-scan', timeoutMs: 120_000,
      command: ['nmap', '-n', '-Pn', '-sT', '--open', '--max-retries', '1', '--host-timeout', '15s', '-p', '1433,1521,27017,3306,5236,5432,6379,9200', '10.17.12.0/24', '-oG', '-'],
    });
    expect(buildDatabaseScanJob({ cidr: '10.17.12.0/24', profile: 'databases_and_ssh', ports: [3307, 5433] })).toEqual({
      runtime: 'shell', networkMode: 'restricted', executionProfile: 'database-network-scan', timeoutMs: 120_000,
      command: ['nmap', '-n', '-Pn', '-sT', '--open', '--max-retries', '1', '--host-timeout', '15s', '-p', '22,1433,1521,3306,3307,5236,5432,5433,6379,9200,27017', '10.17.12.0/24', '-oG', '-'],
    });
  });

  it.each([
    [{ cidr: '10.17.12.1/24', profile: 'common_databases' }, 'CIDR_NOT_NETWORK'],
    [{ cidr: '010.0.0.0/24', profile: 'common_databases' }, 'CIDR_INVALID'],
    [{ cidr: '010.000.000.000/24', profile: 'common_databases' }, 'CIDR_INVALID'],
    [{ cidr: '10.17.12.0/024', profile: 'common_databases' }, 'CIDR_INVALID'],
    [{ cidr: '10.17.12.0/24', profile: 'custom' }, 'SCAN_PROFILE_INVALID'],
    [{ cidr: '10.17.12.0/24', profile: 'common_databases', ports: [0] }, 'SCAN_PORTS_INVALID'],
    [{ cidr: '10.17.12.0/24', profile: 'common_databases', ports: [] }, 'SCAN_PORTS_INVALID'],
    [{ cidr: '127.0.0.1/32', profile: 'common_databases' }, 'SCAN_CIDR_DENIED'],
    [{ cidr: '169.254.169.254/32', profile: 'common_databases' }, 'SCAN_CIDR_DENIED'],
    [{ cidr: '100.100.100.200/32', profile: 'common_databases' }, 'SCAN_CIDR_DENIED'],
    [{ cidr: '255.255.255.255/32', profile: 'common_databases' }, 'SCAN_CIDR_DENIED'],
  ])('rejects uncontrolled request %j', (input, reasonCode) => {
    expect(() => parseDatabaseScanRequest(input)).toThrow(reasonCode);
  });
});
