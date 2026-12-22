import Ajv from 'ajv';
import { describe, expect, it } from 'vitest';
import { investigationToolContract } from './tool-contract.js';
import { getServerMetricsTool } from '../tools/generated/slide-self-mgmt/server_tools.js';
import { queryMetricsTool } from '../tools/ops/query_metrics.js';
import { listActiveAlertsTool } from '../tools/ops/list_active_alerts.js';
import { readNetworkDeviceStatusTool } from './network-device-status-tool.js';
import { readLinuxDiagnosticsTool } from './linux-diagnostics-tool.js';
const resources = [{ type: 'server' as const, id: 3 }];
const budget = { maxWindowMs: 3600000, maxRows: 200 };
describe('model-visible investigation contract', () => {
  it('removes database-only alerts from a server-only investigation', () => {
    expect(investigationToolContract(listActiveAlertsTool, resources, budget)).toBeNull();
    expect(investigationToolContract(queryMetricsTool, resources, budget)?.parameters.properties.resourceType.enum).toEqual(['server']);
  });
  it('advertises only the authorized server and one-hour history', () => {
    const contract = investigationToolContract(getServerMetricsTool, resources, budget)!;
    expect(contract.parameters.properties.range).toMatchObject({ enum: ['1h'] });
    expect(contract.parameters.properties.serverId).toMatchObject({ enum: [3] });
    expect(contract.parameters.properties.maxRows).toMatchObject({ maximum: 100 });
    expect(getServerMetricsTool.parameters.properties.range.enum).toContain('24h');
  });
  it('scopes network_device single-resource tools to networkDeviceId enum and omits them when out of scope (#1249)', () => {
    expect(investigationToolContract(readNetworkDeviceStatusTool, resources, budget)).toBeNull();
    const netContract = investigationToolContract(readNetworkDeviceStatusTool, [{ type: 'network_device', id: 501 }], budget)!;
    expect(netContract.parameters.properties.networkDeviceId).toMatchObject({ type: 'number', enum: [501] });
    expect(netContract.parameters.required).toContain('networkDeviceId');
    expect(netContract.parameters.properties.instance_id).toBeUndefined();
    const linuxContract = investigationToolContract(readLinuxDiagnosticsTool, resources, budget)!;
    expect(linuxContract.parameters.properties.serverId).toMatchObject({ type: 'number', enum: [3] });
    expect(investigationToolContract(readLinuxDiagnosticsTool, [{ type: 'network_device', id: 501 }], budget)).toBeNull();
  });
});

it('keeps typed metric targets correlated in mixed and single-resource contracts', () => {
  for (const scope of [[{ type: 'instance', id: 1 }], [{ type: 'server', id: 3 }], [{ type: 'instance', id: 1 }, { type: 'server', id: 3 }]]) {
    const contract = investigationToolContract(queryMetricsTool, scope, budget)!;
    for (const ref of scope) expect(new Ajv({ strict: false }).compile(contract.parameters)({ resourceType: ref.type, resourceId: ref.id, mode: 'discover' })).toBe(true);
    for (const ref of [{ type: 'instance', id: 3 }, { type: 'server', id: 1 }, { type: 'server', id: 4 }])
      expect(new Ajv({ strict: false }).compile(contract.parameters)({ resourceType: ref.type, resourceId: ref.id, mode: 'discover' })).toBe(false);
    expect(new Ajv({ strict: false }).compile(contract.parameters)({ mode: 'discover' })).toBe(false);
  }
});
