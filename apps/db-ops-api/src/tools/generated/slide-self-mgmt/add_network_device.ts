/** Register a network device in inventory without passing credentials through the Agent channel. */

import type { AnyAgentTool, ToolResult } from '../../types.js';
import { toolCatalog } from '../../catalog.js';
import { inventoryMutations } from '../../../monitoring/hertzbeat/inventory-mutations.js';
import { networkDeviceDatabaseService } from '../../../network-devices/network-device-database-service.js';
import {
  MONITOR_OVERRIDE_SCHEMA_PROPS,
  guardCrudActor,
  invalidArg,
  isIntInRange,
  optionalNonEmptyString,
  toolError,
  validateMonitorOverrideArgs,
} from './crud-tool-helpers.js';

interface AddNetworkDeviceArgs {
  name: string;
  host: string;
  vendor?: 'huawei' | 'cisco';
  label?: string;
  site?: string;
  model?: string;
  os_version?: string;
  serial_number?: string;
  snmp_port?: number;
  ssh_port?: number;
  hertzbeat_collection_interval?: number;
  hertzbeat_monitor_host?: string | null;
  hertzbeat_monitor_port?: number | null;
}

export const addNetworkDeviceTool: AnyAgentTool = {
  name: 'slide_add_network_device',
  description: '将 Huawei 或 Cisco 网络设备登记到 Slide 资源列表；凭据需在网络设备页面另行配置',
  parameters: {
    type: 'object',
    properties: {
      name: { type: 'string', description: '网络设备名称' },
      host: { type: 'string', description: '网络设备 IP 地址或主机名' },
      vendor: { type: 'string', description: '设备厂商，默认 huawei', enum: ['huawei', 'cisco'], default: 'huawei' },
      label: { type: 'string', description: '显示标签（可选）' },
      site: { type: 'string', description: '站点（可选）' },
      model: { type: 'string', description: '设备型号（可选）' },
      os_version: { type: 'string', description: '操作系统版本（可选）' },
      serial_number: { type: 'string', description: '序列号（可选）' },
      snmp_port: { type: 'number', description: 'SNMP 端口，默认 161', default: 161 },
      ssh_port: { type: 'number', description: 'SSH 端口，默认 22', default: 22 },
      ...MONITOR_OVERRIDE_SCHEMA_PROPS,
    },
    required: ['name', 'host'],
  },
  group: 'db_ops',
  requiresApproval: true,
  dangerLevel: 3,
  requiredPermissions: ['network_devices:manage'],
  handler: async (args, context): Promise<ToolResult> => {
    const guarded = guardCrudActor(args, context, {
      allowCredentialRef: false,
      credentialMessage: '禁止向 Agent Tool 传递网络设备明文凭据',
      credentialNextActions: ['先登记设备，再在网络设备页面配置 SNMP/SSH 凭据'],
      serviceDeniedMessage: '服务主体禁止直接纳管网络设备',
      boundaryDeniedMessage: '受限委派会话禁止新建网络设备',
    });
    const validationError = validateArgs(args);
    if (validationError && !('error' in guarded && guarded.error.errorCode !== 'MISSING_ACTOR' && guarded.error.errorCode !== 'SERVICE_ACTOR_DENIED' && guarded.error.errorCode !== 'RESOURCE_BOUNDARY_DENIED')) {
      return invalidArg(validationError);
    }
    if ('error' in guarded) return guarded.error;
    if (validationError) return invalidArg(validationError);

    const input = args as unknown as AddNetworkDeviceArgs;
    const host = input.host.trim().toLowerCase();
    const snmpPort = input.snmp_port ?? 161;
    try {
      const existing = (await networkDeviceDatabaseService.getAllDevices())
        .find((device) => device.host.toLowerCase() === host && device.snmp_port === snmpPort);
      if (existing) return existingResult(existing.id, existing.name);

      const created = await inventoryMutations.createNetworkDevice({
        body: {
          name: input.name.trim(),
          host,
          vendor: input.vendor ?? 'huawei',
          label: optionalNonEmptyString(input.label),
          site: optionalNonEmptyString(input.site),
          model: optionalNonEmptyString(input.model),
          osVersion: optionalNonEmptyString(input.os_version),
          serialNumber: optionalNonEmptyString(input.serial_number),
          snmpPort,
          sshPort: input.ssh_port ?? 22,
          collectionEnabled: false,
          createdBy: guarded.actor.userId,
          ...(input.hertzbeat_collection_interval !== undefined ? { hertzbeat_collection_interval: input.hertzbeat_collection_interval } : {}),
          ...(input.hertzbeat_monitor_host !== undefined ? { hertzbeat_monitor_host: input.hertzbeat_monitor_host } : {}),
          ...(input.hertzbeat_monitor_port !== undefined ? { hertzbeat_monitor_port: input.hertzbeat_monitor_port } : {}),
        },
        actorUserId: guarded.actor.userId,
      });

      if (created.errorCode === 'NETWORK_DEVICE_EXISTS') {
        const winner = await networkDeviceDatabaseService.getAllDevices()
          .then((devices) => devices.find((device) => device.host.toLowerCase() === host && device.snmp_port === snmpPort))
          .catch(() => undefined);
        return existingResult(winner?.id, winner?.name);
      }
      if (!created.success || !created.deviceId) {
        return toolError(`网络设备纳管失败：${created.error ?? 'NETWORK_DEVICE_OPERATION_FAILED'}`, 'CREATE_NETWORK_DEVICE_FAILED', {
          details: { terminal: false, retryable: true },
          next_actions: ['检查目标地址和网络设备存储状态后重试'],
        });
      }
      const hertzbeat = created.hertzbeat ?? { synced: false, syncStatus: 'none' as const };
      return {
        success: true,
        status: 'success',
        data: { networkDeviceId: created.deviceId, name: input.name.trim(), credentialStatus: 'pending_credentials', hertzbeat },
        artifacts: { networkDeviceId: created.deviceId },
        summary: `已将网络设备 "${input.name.trim()}" 登记到资源列表，等待配置凭据`,
        details: { networkDeviceId: created.deviceId, host, snmpPort, hertzbeat, terminal: false, retryable: false },
        next_actions: ['在网络设备页面配置 SNMP 凭据；需要配置备份时再配置 SSH 凭据（主机密钥指纹可选）'],
      };
    } catch {
      return toolError('网络设备纳管失败', 'ADD_NETWORK_DEVICE_FAILED', {
        details: { terminal: false, retryable: true },
        next_actions: ['检查网络设备存储状态后重试'],
      });
    }
  },
};

function validateArgs(args: Record<string, unknown>): string | null {
  if (typeof args.name !== 'string' || !args.name.trim()) return 'name 不能为空';
  if (typeof args.host !== 'string' || !args.host.trim()) return 'host 不能为空';
  if (args.vendor !== undefined && args.vendor !== 'huawei' && args.vendor !== 'cisco') return 'vendor 必须是 huawei 或 cisco';
  for (const key of ['snmp_port', 'ssh_port'] as const) {
    if (args[key] !== undefined && !isIntInRange(args[key], 1, 65535)) return `${key} 必须是 1-65535 之间的整数`;
  }
  return validateMonitorOverrideArgs(args);
}

function existingResult(id?: number, name?: string): ToolResult {
  return {
    success: false,
    status: 'warning',
    error: name ? `该地址已被网络设备 "${name}" 纳管` : '该网络设备地址和 SNMP 端口已被纳管',
    errorCode: 'NETWORK_DEVICE_EXISTS',
    data: { ...(id ? { networkDeviceId: id, name } : {}), credentialStatus: 'existing' },
    ...(id ? { artifacts: { networkDeviceId: id } } : {}),
    details: { ...(id ? { networkDeviceId: id } : {}), terminal: true, retryable: false },
    next_actions: [id ? `复用已有网络设备 ID ${id}，不要重复纳管` : '刷新网络设备列表以查询已有设备，不要重复纳管'],
  };
}

toolCatalog.register(addNetworkDeviceTool);
