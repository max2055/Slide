import { describe, expect, it } from 'vitest';
import { createConfigurationRegistry } from '../config/registry.js';
import { createBuiltinRegistry } from '../packages/builtins.js';
import { createSnmpPackage } from '../snmp/package.js';
import { InMemoryTemplateRepository } from './repository.js';
import {
  OFFICIAL_SOURCES, ZABBIX_REFERENCE, convertOfficialTemplate, isSingleItemThreshold, parseOfficialExport,
  type ZabbixExport, type ZabbixItem,
} from './zabbix-official-templates.js';
import { importConvertedTemplate } from './zabbix-template-import.js';

const source = (category: 'database' | 'server' | 'network_device') =>
  OFFICIAL_SOURCES.find(entry => entry.category === category)!;

const item = (uuid: string, name: string, key: string, extra: Partial<ZabbixItem> = {}): ZabbixItem =>
  ({ uuid, name, key, ...extra });

const exportOf = (category: 'database' | 'server' | 'network_device', items: ZabbixItem[], prototypes: ZabbixItem[] = [], triggers: ZabbixExport['zabbix_export']['triggers'] = []): ZabbixExport => ({
  zabbix_export: {
    version: '7.0',
    templates: [{
      uuid: source(category).template_uuid,
      template: source(category).template_name,
      name: source(category).template_name,
      items,
      discovery_rules: prototypes.length ? [{
        uuid: 'disc-1', name: 'discovery', key: 'vfs.fs.get', item_prototypes: prototypes,
      }] : [],
      macros: category === 'database'
        ? [{ macro: '{$MYSQL.USER}', value: 'x' }, { macro: '{$MYSQL.PASSWORD}', value: 'x' }, { macro: '{$MYSQL.DSN}', value: 'x' }]
        : [],
    }],
    triggers,
    graphs: [{ name: 'upstream graph' }],
  },
});

const registry = (category: 'database' | 'server' | 'network_device') =>
  category === 'network_device' ? createSnmpPackage().registry : createBuiltinRegistry();

describe('MAX-237 T3 official Zabbix conversion', () => {
  it('parses only the fixed 7.0 export shape', () => {
    expect(parseOfficialExport('zabbix_export:\n  version: "7.0"\n  templates: []\n').zabbix_export.version).toBe('7.0');
    expect(() => parseOfficialExport('templates: []')).toThrow('ZABBIX_EXPORT_INVALID');
  });

  it('converts only the MySQL read-only Uptime item and drops credential macros', () => {
    const converted = convertOfficialTemplate(exportOf('database', [
      item('70491bf6b6af401c9dfb10c0cbfddee1', 'Get database', 'db.odbc.get[get_database,"{$MYSQL.DSN}"]', { type: 'ODBC', delay: '1h' }),
      item('8fbad224ebdf46e7b25a0be015f21972', 'Uptime', 'mysql.uptime', { type: 'DEPENDENT', delay: '0' }),
      item('2f0ced88c4524455bf790b3bc6512d04', 'Queries per second', 'mysql.queries.rate', { type: 'DEPENDENT', delay: '0' }),
    ]), source('database'), registry('database'));
    expect(converted.items).toHaveLength(1);
    expect(converted.items[0]).toMatchObject({
      item_id: '8fbad224ebdf46e7b25a0be015f21972',
      metric: { id: 'db.uptime_seconds', semantic_version: '1.0.0' },
      unit: 's',
    });
    expect(converted.unsupported.map(entry => entry.reason))
      .toEqual(['odbc_raw_not_a_metric', 'derived_not_selectable']);
    expect(converted.credential_macros_dropped.sort())
      .toEqual(['{$MYSQL.DSN}', '{$MYSQL.PASSWORD}', '{$MYSQL.USER}']);
    expect(converted.triggers).toEqual([]);
  });

  it('converts the Linux items that the existing SSH collector actually measures', () => {
    const converted = convertOfficialTemplate(exportOf('server', [
      item('48528aa936a04c8189375a6eae4033da', 'Load average (1m avg)', 'system.cpu.load[all,avg1]'),
      item('8537f6c6ac6b438c80caf227946df891', 'System uptime', 'system.uptime', { delay: '30s' }),
      item('403cebed115441369e94d35d070ca7b8', 'Memory utilization', 'vm.memory.utilization', { type: 'DEPENDENT', delay: '0' }),
      item('ca4235ec7607469cb0124a6253d3c489', 'CPU utilization', 'system.cpu.util', { type: 'DEPENDENT', delay: '0' }),
      item('df561a0cece94760a78704edf7da7326', 'Host name of Zabbix agent running', 'agent.hostname', { delay: '1h' }),
    ], [
      item('efee06a191aa4e5c8faa2762988b6955', 'FS [{#FSNAME}]: Space: Used', 'vfs.fs.dependent.size[{#FSNAME},used]'),
      item('a6d90e0bc5ef4fb7acee8682687c485f', 'FS [{#FSNAME}]: Space: Total', 'vfs.fs.dependent.size[{#FSNAME},total]'),
    ]), source('server'), registry('server'));
    expect(converted.items.map(entry => entry.metric.id).sort()).toEqual([
      'host.filesystem.size_bytes', 'host.filesystem.used_bytes',
      'linux.load.one_minute', 'linux.memory.used_percent', 'linux.uptime.seconds',
    ]);
    const reasons = Object.fromEntries(converted.unsupported.map(entry => [entry.upstream.key, entry.reason]));
    expect(reasons['agent.hostname']).toBe('zabbix_agent_unsupported');
    expect(reasons['system.cpu.util']).toBe('semantics_mismatch');
    expect(converted.items.find(entry => entry.metric.id === 'linux.memory.used_percent')?.note).toContain('MemAvailable');
  });

  it('converts only Huawei OIDs that SnmpDiscovery already reads', () => {
    const converted = convertOfficialTemplate(exportOf('network_device', [
      item('e9dd0d849aaa499da9e2ef9e21ccd50e', 'Uptime (network)', 'system.net.uptime[sysUpTime.0]', { type: 'SNMP_AGENT', delay: '30s' }),
      item('202c91a61d644285a0d74d88ae1b1a79', 'Uptime (hardware)', 'system.hw.uptime[hrSystemUptime.0]', { type: 'SNMP_AGENT' }),
      item('1cd98c8030f14fbca6abee35eb87e45b', 'ICMP ping', 'icmpping', { type: 'SIMPLE' }),
    ], [
      item('1659d815112945478585fceef9318e68', 'Operational status', 'net.if.status[ifOperStatus.{#SNMPINDEX}]', { type: 'SNMP_AGENT' }),
      item('e5323fadbfbe4773ab450312a2c29164', 'Bits received', 'net.if.in[ifHCInOctets.{#SNMPINDEX}]', { type: 'SNMP_AGENT', units: 'bps' }),
      item('c45208952a8f43e7a4ac90dbc9bf2eac', 'Speed', 'net.if.speed[ifHighSpeed.{#SNMPINDEX}]', { type: 'SNMP_AGENT', units: 'bps' }),
      item('f6135b96b3584060b3a605312748edf4', 'Interface type', 'net.if.type[ifType.{#SNMPINDEX}]', { type: 'SNMP_AGENT' }),
    ]), source('network_device'), registry('network_device'));
    expect(converted.items.map(entry => entry.metric.id).sort()).toEqual([
      'network.interface.oper_up',
      'snmp.agent.uptime_seconds',
      'snmp.interface.rx_octets_total',
      'snmp.interface.speed_bits_per_second',
    ]);
    const reasons = Object.fromEntries(converted.unsupported.map(entry => [entry.upstream.key, entry.reason]));
    expect(reasons['system.hw.uptime[hrSystemUptime.0]']).toBe('snmp_oid_unmapped');
    expect(reasons['icmpping']).toBe('icmp_not_collected');
    expect(reasons['net.if.type[ifType.{#SNMPINDEX}]']).toBe('snmp_oid_unmapped');
    expect(converted.items[0]!.upstream.units).toBeNull();
  });

  it('rejects a commit or export version that is not pinned', () => {
    const doc = exportOf('database', [item('u1', 'Uptime', 'mysql.uptime')]);
    doc.zabbix_export.version = '7.2';
    expect(() => convertOfficialTemplate(doc, source('database'), registry('database')))
      .toThrow('ZABBIX_EXPORT_VERSION_UNSUPPORTED');
    expect(ZABBIX_REFERENCE.commit).toBe('6542e21fe6adc8ab7bf903c2a9d1df80e80366cd');
  });

  it('detects a single-item threshold expression but keeps no expression engine', () => {
    expect(isSingleItemThreshold('last(/MySQL by ODBC/mysql.uptime)>0')).toEqual({ key: 'mysql.uptime' });
    expect(isSingleItemThreshold('last(/Linux by Zabbix agent/proc.num)/last(/Linux by Zabbix agent/kernel.maxproc)*100>80'))
      .toBeNull();
    const converted = convertOfficialTemplate(exportOf('database', [item('u1', 'Uptime', 'mysql.uptime')], [], [{
      uuid: 't1', name: 'restarted', expression: 'last(/MySQL by ODBC/mysql.uptime)>0',
    }]), source('database'), registry('database'));
    expect(converted.triggers).toEqual([{
      upstream: { uuid: 't1', name: 'restarted', expression: 'last(/MySQL by ODBC/mysql.uptime)>0', priority: null },
      reason: 'not_single_converted_item_threshold',
    }]);
  });
});

describe('MAX-237 T3 idempotent import through the repository port', () => {
  const converted = () => convertOfficialTemplate(exportOf('network_device', [
    item('e9dd0d849aaa499da9e2ef9e21ccd50e', 'Uptime (network)', 'system.net.uptime[sysUpTime.0]', { type: 'SNMP_AGENT' }),
  ], [
    item('1659d815112945478585fceef9318e68', 'Operational status', 'net.if.status[ifOperStatus.{#SNMPINDEX}]', { type: 'SNMP_AGENT' }),
    item('e5323fadbfbe4773ab450312a2c29164', 'Bits received', 'net.if.in[ifHCInOctets.{#SNMPINDEX}]', { type: 'SNMP_AGENT' }),
  ]), source('network_device'), registry('network_device'));

  it('creates one template, then reports an identical re-import as a no-op', async () => {
    const repository = new InMemoryTemplateRepository();
    const registry = createSnmpPackage().registry;
    const first = await importConvertedTemplate(repository, registry, converted(), { now: '2026-10-27T00:00:00.000Z' });
    expect(first.action).toBe('created');
    expect(first.item_count).toBe(3);
    expect((await repository.listTemplates({})).items).toHaveLength(1);
    const second = await importConvertedTemplate(repository, registry, converted(), { now: '2026-10-27T00:05:00.000Z' });
    expect(second.action).toBe('noop');
    expect(second.version).toBe(first.version);
    expect(second.item_count).toBe(3);
    expect((await repository.listTemplates({})).items).toHaveLength(1);
    expect(await repository.listVersions(first.template_id)).toHaveLength(1);
  });

  it('never impersonates a user and keeps the pinned source in the migration lineage', async () => {
    const repository = new InMemoryTemplateRepository();
    const result = await importConvertedTemplate(repository, createSnmpPackage().registry, converted(), {
      now: '2026-10-27T00:00:00.000Z',
    });
    expect(result.template.created_by).toBeNull();
    expect(result.current.source_chain.actor_id).toBeNull();
    expect(result.current.source_chain.migration_ref).toContain('zabbix-7.0.21@6542e21f');
    expect(result.current.aggregate.triggers).toEqual([]);
    expect(result.template.status).toBe('active');
  });

  it('converts and idempotently imports official Zabbix Oracle by ODBC items for Oracle 11.2', async () => {
    const oracleSource = OFFICIAL_SOURCES.find(entry => entry.template_uuid === '00ade9277d7c41e8b57d638b22d54372')!;
    expect(oracleSource).toBeDefined();
    const doc: ZabbixExport = {
      zabbix_export: {
        version: '7.0',
        templates: [{
          uuid: oracleSource.template_uuid,
          template: 'Oracle by ODBC',
          name: 'Oracle by ODBC',
          items: [
            item('dde19b79507648bd80a82a0575bf8671', 'Get instance state', 'db.odbc.get[get_instance_state]', { type: 'ODBC' }),
            item('3c817d2b45fc471aa86771ce1739de6f', 'Uptime', 'oracle.uptime', { type: 'DEPENDENT', units: 's' }),
            item('3459ae7c82454882a9655db8a83120fd', 'Session count', 'oracle.session_count', { type: 'DEPENDENT' }),
            item('721c04b5f3ba42d0ae7acceb5876c360', 'Processes limit', 'oracle.processes_limit', { type: 'DEPENDENT' }),
            item('ebc142a0784041d2bbe982c4d766b98f', 'Sessions limit', 'oracle.session_limit', { type: 'DEPENDENT' }),
            item('533ae91bb94e4077870aa362a8cea7e5', 'Number of processes', 'oracle.processes_count', { type: 'DEPENDENT' }),
            item('751fe010337e40a5a12fc24d327ffcee', 'Datafiles count', 'oracle.db_files_count', { type: 'DEPENDENT' }),
            item('a0e263bf207042058b5d9d2e735e05eb', 'Datafiles limit', 'oracle.db_files_limit', { type: 'DEPENDENT' }),
            item('65064008eef54657b7b7f2beeba70b0a', 'Redo logs available to switch', 'oracle.redo_logs_available', { type: 'DEPENDENT' }),
            item('085c097ab3b34f07b262caf80703b469', 'PGA, Total allocated', 'oracle.total_pga_allocated', { type: 'DEPENDENT', units: 'B' }),
            item('e0e88ce92ece4ca0b776f09dc4ec5039', 'PGA, Total inuse', 'oracle.total_pga_used', { type: 'DEPENDENT', units: 'B' }),
            item('1f532b6599f34db285b60a8879638d75', 'PGA, Aggregate target parameter', 'oracle.pga_target', { type: 'DEPENDENT', units: 'B' }),
            item('836e01f5247a468dbf1866a744979376', 'Buffer cache hit ratio', 'oracle.buffer_cache_hit_ratio', { type: 'DEPENDENT', units: '%' }),
          ],
          macros: [
            { macro: '{$ORACLE.USER}', value: 'x' },
            { macro: '{$ORACLE.PASSWORD}', value: 'x' },
            { macro: '{$ORACLE.HOST}', value: 'x' },
            { macro: '{$ORACLE.PORT}', value: '1521' },
            { macro: '{$ORACLE.SERVICE}', value: 'orcl' },
            { macro: '{$ORACLE.DRIVER}', value: 'oracle' },
          ],
        }],
      },
    };
    const configRegistry = createConfigurationRegistry();
    const converted = convertOfficialTemplate(doc, oracleSource, configRegistry);
    expect(converted.items).toHaveLength(11);
    expect(converted.items.map(entry => entry.metric.id).sort()).toEqual([
      'db.uptime_seconds',
      'oracle.datafiles.count',
      'oracle.datafiles.limit',
      'oracle.pga.allocated_bytes',
      'oracle.pga.inuse_bytes',
      'oracle.pga.target_bytes',
      'oracle.processes.count',
      'oracle.processes.limit',
      'oracle.redo_logs.available',
      'oracle.sessions.count',
      'oracle.sessions.limit',
    ]);
    expect(converted.unsupported.map(entry => [entry.upstream.key, entry.reason])).toEqual([
      ['db.odbc.get[get_instance_state]', 'odbc_raw_not_a_metric'],
      ['oracle.buffer_cache_hit_ratio', 'no_matching_slide_metric'],
    ]);
    expect(converted.credential_macros_dropped.sort()).toEqual([
      '{$ORACLE.DRIVER}', '{$ORACLE.HOST}', '{$ORACLE.PASSWORD}',
      '{$ORACLE.PORT}', '{$ORACLE.SERVICE}', '{$ORACLE.USER}',
    ]);

    const repository = new InMemoryTemplateRepository();
    const first = await importConvertedTemplate(repository, configRegistry, converted, { now: '2026-11-27T08:00:00.000Z' });
    expect(first.action).toBe('created');
    expect(first.item_count).toBe(11);
    expect(first.template.status).toBe('active');
    const second = await importConvertedTemplate(repository, configRegistry, converted, { now: '2026-11-27T08:05:00.000Z' });
    expect(second.action).toBe('noop');
  });

  it('converts and idempotently imports official Zabbix PostgreSQL by ODBC items for PG 16.16', async () => {
    const pgSource = OFFICIAL_SOURCES.find(entry => entry.template_uuid === 'e0a7c3e725c445228b03116dc6114fe9')!;
    expect(pgSource).toBeDefined();
    const doc: ZabbixExport = {
      zabbix_export: {
        version: '7.0',
        templates: [{
          uuid: pgSource.template_uuid,
          template: 'PostgreSQL by ODBC',
          name: 'PostgreSQL by ODBC',
          items: [
            item('1d267b6aed064d03b4f464b27c1e897e', 'Get connections sum', 'db.odbc.select[pgsql.connections.sum,,"Database={$PG.DATABASE};{$PG.CONNSTRING.ODBC}"]', { type: 'ODBC' }),
            item('817c494132044fff88ea4c9fcaacb60a', 'Uptime', 'db.odbc.select[pgsql.uptime,,"Database={$PG.DATABASE};{$PG.CONNSTRING.ODBC}"]', { type: 'ODBC', units: 'uptime' }),
            item('4d092ed405e2410f9e1a4cdb31249fe0', 'Connections sum: Total', 'pgsql.connections.sum.total', { type: 'DEPENDENT' }),
            item('5e3e5b6a244c4dfdacc7167196e28d7d', 'Connections sum: Active', 'pgsql.connections.sum.active', { type: 'DEPENDENT' }),
            item('8b777c5628c4462580f1ae70790fb584', 'Connections sum: Idle', 'pgsql.connections.sum.idle', { type: 'DEPENDENT' }),
            item('7851bc86735e46a48fd5c82d83ef066a', 'Connections sum: Idle in transaction', 'pgsql.connections.sum.idle_in_transaction', { type: 'DEPENDENT' }),
            item('7f525a9b9b6a494db660649388b8cb21', 'Connections sum: Waiting', 'pgsql.connections.sum.waiting', { type: 'DEPENDENT' }),
            item('2b2ca7abb85b4ae1992cbfc6902206a1', 'Connections sum: Total, %', 'pgsql.connections.sum.total_pct', { type: 'DEPENDENT', units: '%' }),
            item('dd79edeb2d65420fb58d587e411c440f', 'Count of autovacuum workers', 'db.odbc.select[pgsql.autovacuum.count,,"Database={$PG.DATABASE};{$PG.CONNSTRING.ODBC}"]', { type: 'ODBC' }),
            item('26da7e85356644cdbe4d9efd20e43dd2', 'Dbstat: Backends connected', 'pgsql.dbstat.sum.numbackends', { type: 'DEPENDENT' }),
            item('d156db3cb35049a88179060583961156', 'Replication: Standby count', 'db.odbc.select[pgsql.replication.count,,"Database={$PG.DATABASE};{$PG.CONNSTRING.ODBC}"]', { type: 'ODBC' }),
            item('f8205cdd902a4a688b5bcb7f65d8e41d', 'Replication: Recovery role', 'db.odbc.select[pgsql.replication.recovery_role,,"Database={$PG.DATABASE};{$PG.CONNSTRING.ODBC}"]', { type: 'ODBC' }),
          ],
          discovery_rules: [{
            uuid: 'db-disc', name: 'Database discovery', key: 'db.odbc.discovery[pgsql.db.discovery]',
            item_prototypes: [
              item('f6bc4dd7f66a4a399a16230b6a7a8f2d', 'DB [{#DBNAME}]: Database size', 'db.odbc.select[pgsql.db.size,,"Database={#DBNAME};{$PG.CONNSTRING.ODBC}"]', { type: 'ODBC', units: 'B' }),
            ],
          }],
          macros: [
            { macro: '{$PG.USER}', value: 'x' },
            { macro: '{$PG.PASSWORD}', value: 'x' },
            { macro: '{$PG.CONNSTRING.ODBC}', value: 'x' },
            { macro: '{$PG.DATABASE}', value: 'postgres' },
          ],
        }],
      },
    };
    const configRegistry = createConfigurationRegistry();
    const converted = convertOfficialTemplate(doc, pgSource, configRegistry);
    expect(converted.items).toHaveLength(12);
    expect(converted.items.map(entry => entry.metric.id).sort()).toEqual([
      'db.uptime_seconds',
      'postgresql.autovacuum.workers',
      'postgresql.backends.connected',
      'postgresql.connections.active',
      'postgresql.connections.client_total',
      'postgresql.connections.idle',
      'postgresql.connections.idle_in_transaction',
      'postgresql.connections.used_percent',
      'postgresql.connections.waiting',
      'postgresql.database.disk_bytes',
      'postgresql.replication.in_recovery',
      'postgresql.replication.standby_count',
    ]);
    expect(converted.credential_macros_dropped.sort()).toEqual([
      '{$PG.CONNSTRING.ODBC}', '{$PG.DATABASE}', '{$PG.PASSWORD}', '{$PG.USER}',
    ]);

    const repository = new InMemoryTemplateRepository();
    const first = await importConvertedTemplate(repository, configRegistry, converted, { now: '2026-11-27T09:00:00.000Z' });
    expect(first.action).toBe('created');
    expect(first.item_count).toBe(12);
    expect(first.template.status).toBe('active');
    const second = await importConvertedTemplate(repository, configRegistry, converted, { now: '2026-11-27T09:05:00.000Z' });
    expect(second.action).toBe('noop');
  });
});
