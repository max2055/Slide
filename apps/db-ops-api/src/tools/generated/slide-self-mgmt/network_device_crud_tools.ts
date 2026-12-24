/**
 * Tier 1 Network Device Update & Delete Agent Tools
 */

import { inventoryMutations } from '../../../monitoring/hertzbeat/inventory-mutations.js';
import { managedInventoryService } from '../../../monitoring/hertzbeat/inventory-service.js';
import { networkDeviceDatabaseService } from '../../../network-devices/network-device-database-service.js';
import { toolCatalog } from '../../catalog.js';
import type { AnyAgentTool, ToolResult } from '../../types.js';
import {
  MONITOR_OVERRIDE_SCHEMA_PROPS,
  createDeleteResourceTool,
  guardCrudActor,
  invalidArg,
  isIntInRange,
  isPositiveInt,
  toolError,
  validateMonitorOverrideArgs,
} from './crud-tool-helpers.js';

export const updateNetworkDeviceTool: AnyAgentTool = {
  name: 'slide_update_network_device',
  description: '更新已纳管网络设备的非敏感元数据与 HertzBeat 监控覆盖项；SNMP/SSH 凭据请在网络设备页面维护，严禁向工具传递凭据',
  parameters: {
    type: 'object',
    properties: {
      network_device_id: { type: 'number', description: '网络设备 ID' },
      name: { type: 'string', description: '可选：设备名称' },
      host: { type: 'string', description: '可选：设备 IP 或主机名' },
      vendor: { type: 'string', description: '可选：设备厂商', enum: ['huawei', 'cisco'] },
      label: { type: 'string', description: '可选：显示标签' },
      site: { type: 'string', description: '可选：站点' },
      model: { type: 'string', description: '可选：型号' },
      os_version: { type: 'string', description: '可选：操作系统版本' },
      serial_number: { type: 'string', description: '可选：序列号' },
      snmp_port: { type: 'number', description: '可选：SNMP 端口（1-65535）' },
      ssh_port: { type: 'number', description: '可选：SSH 端口（1-65535）' },
      collection_enabled: { type: 'boolean', description: '可选：是否启用采集' },
      ...MONITOR_OVERRIDE_SCHEMA_PROPS,
    },
    required: ['network_device_id'],
  },
  group: 'db_ops',
  requiresApproval: true,
  dangerLevel: 3,
  requiredPermissions: ['network_devices:manage'],
  handler: async (args, context): Promise<ToolResult> => {
    const guarded = guardCrudActor(args, context, {
      allowCredentialRef: false,
      credentialMessage: '禁止向 Agent Tool 传递网络设备凭据，SNMP/SSH 凭据请在网络设备页面维护',
      credentialNextActions: ['移除凭据参数，或前往网络设备页面维护 SNMP/SSH 凭据'],
      serviceDeniedMessage: '服务主体禁止直接修改网络设备配置',
    });
    if ('error' in guarded) return guarded.error;
    const { actor } = guarded;
    if (!isPositiveInt(args.network_device_id)) return invalidArg('network_device_id 必须为正整数');
    const deviceId = args.network_device_id;
    if (actor.resourceBoundary && !actor.resourceBoundary.networkDeviceIds.includes(deviceId)) {
      return toolError('目标网络设备超出当前会话资源边界', 'RESOURCE_FORBIDDEN');
    }

    if (args.name !== undefined && (typeof args.name !== 'string' || !args.name.trim())) return invalidArg('name 不能为空');
    if (args.host !== undefined && (typeof args.host !== 'string' || !args.host.trim())) return invalidArg('host 不能为空');
    if (args.vendor !== undefined && args.vendor !== 'huawei' && args.vendor !== 'cisco') return invalidArg('vendor 必须是 huawei 或 cisco');
    for (const key of ['label', 'site', 'model', 'os_version', 'serial_number'] as const) {
      if (args[key] !== undefined && args[key] !== null && typeof args[key] !== 'string') return invalidArg(`${key} 必须为字符串`);
    }
    for (const key of ['snmp_port', 'ssh_port'] as const) {
      if (args[key] !== undefined && !isIntInRange(args[key], 1, 65535)) return invalidArg(`${key} 必须是 1-65535 之间的整数`);
    }
    if (args.collection_enabled !== undefined && typeof args.collection_enabled !== 'boolean') return invalidArg('collection_enabled 必须为布尔值');
    const overrideErr = validateMonitorOverrideArgs(args);
    if (overrideErr) return invalidArg(overrideErr);

    const body: Record<string, unknown> = {};
    const updatedFields: string[] = [];
    const copyField = (argKey: string, bodyKey = argKey, transform?: (v: any) => unknown) => {
      if (args[argKey] !== undefined) {
        body[bodyKey] = transform ? transform(args[argKey]) : args[argKey];
        updatedFields.push(argKey);
      }
    };
    copyField('name', 'name', (v: string) => v.trim());
    copyField('host', 'host', (v: string) => v.trim().toLowerCase());
    for (const k of ['vendor', 'label', 'site', 'model', 'os_version', 'serial_number', 'snmp_port', 'ssh_port'] as const) copyField(k);
    copyField('collection_enabled', 'collectionEnabled');
    for (const k of ['hertzbeat_collection_interval', 'hertzbeat_monitor_host', 'hertzbeat_monitor_port'] as const) copyField(k);

    if (updatedFields.length === 0) return toolError('请提供至少一个要更新的字段', 'NO_UPDATE_FIELDS');

    try {
      const mutation = await inventoryMutations.updateNetworkDevice({ id: deviceId, body, actorUserId: actor.userId });
      if (!mutation.success) {
        const errorCode = mutation.error === '网络设备不存在'
          ? 'NETWORK_DEVICE_NOT_FOUND'
          : mutation.error && /^[A-Z][A-Z0-9_]{2,}$/.test(mutation.error)
            ? mutation.error
            : 'UPDATE_NETWORK_DEVICE_FAILED';
        return toolError(
          mutation.error === 'MANAGED_MONITOR_IDENTITY_LOCKED'
            ? '设备已绑定 HertzBeat 监控任务，无法修改 host、snmp_port 或 vendor'
            : `更新网络设备失败：${mutation.error ?? 'UPDATE_NETWORK_DEVICE_FAILED'}`,
          errorCode,
          { details: { networkDeviceId: deviceId, statusCode: mutation.statusCode }, next_actions: ['核对网络设备参数及监控绑定状态后重试'] },
        );
      }
      const hertzbeat = mutation.hertzbeat ?? { synced: false, syncStatus: 'none' as const };
      return {
        success: true,
        status: 'success',
        data: { networkDeviceId: deviceId, updatedFields, hertzbeat },
        summary: `✅ 成功更新网络设备 ID ${deviceId} 配置：${updatedFields.join(', ')}`,
        details: { networkDeviceId: deviceId, updatedFields, hertzbeat },
        next_actions: hertzbeat.warning ? [`网络设备已更新，但 HertzBeat 同步提示 ${hertzbeat.warning}`] : [],
      };
    } catch {
      return toolError('更新网络设备失败', 'UPDATE_NETWORK_DEVICE_FAILED', {
        details: { networkDeviceId: deviceId, retryable: false },
        next_actions: ['请核对网络设备状态后再操作'],
      });
    }
  },
};

export const deleteNetworkDeviceTool: AnyAgentTool = createDeleteResourceTool({
  name: 'slide_delete_network_device',
  description: '不可逆删除已纳管网络设备（强制人工单次审批），复用受控删除、资源关联保护与 HertzBeat 远端清理流程',
  permission: 'network_devices:manage',
  idArg: 'network_device_id',
  idArgDescription: '待删除的网络设备 ID',
  idResultKey: 'networkDeviceId',
  resourceLabel: '网络设备',
  boundaryKey: 'networkDeviceIds',
  defaultErrorCode: 'DELETE_NETWORK_DEVICE_FAILED',
  catchError: '删除网络设备失败或平台暂不可用，请先核对设备状态',
  catchNextAction: '先核对网络设备列表，确认结果前不要盲目重放',
  deleteResource: (id, opts, actor) => managedInventoryService.deleteNetworkDevice(id, opts, (targetId) => networkDeviceDatabaseService.deleteDevice(targetId, actor.userId)),
  mapFailure: (networkDeviceId, outcome) => {
    const nextActions = outcome.forceLocalAllowed
      ? ['HertzBeat 远端监控删除失败；若确认远端不可达且可接受手工清理远端任务，可由人工重新审批后以 force_local=true 强制仅删本地记录']
      : outcome.error === 'NETWORK_DEVICE_HAS_RELATIONS'
        ? ['该网络设备仍存在有效拓扑关联关系，请先解除关联后再删除']
        : outcome.error === 'HERTZBEAT_ALERT_RULE_BOUND'
          ? ['该监控任务仍绑定了告警规则，请先解绑对应告警规则后再删除']
          : ['核对网络设备状态与关联关系后再操作'];
    return toolError(
      `删除网络设备失败：${outcome.error ?? 'DELETE_NETWORK_DEVICE_FAILED'}`,
      outcome.error === '网络设备不存在' ? 'NETWORK_DEVICE_NOT_FOUND' : (outcome.error ?? 'DELETE_NETWORK_DEVICE_FAILED'),
      {
        data: { networkDeviceId, ...(outcome.forceLocalAllowed ? { forceLocalAllowed: true } : {}) },
        details: { networkDeviceId, statusCode: outcome.statusCode, forceLocalAllowed: Boolean(outcome.forceLocalAllowed) },
        next_actions: nextActions,
      },
    );
  },
});

export const networkDeviceCrudTools = [updateNetworkDeviceTool, deleteNetworkDeviceTool];
toolCatalog.registerAll(networkDeviceCrudTools);
