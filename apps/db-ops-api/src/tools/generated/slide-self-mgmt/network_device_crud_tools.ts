/**
 * Tier 1 Network Device Update & Delete Agent Tools
 *
 * - `slide_update_network_device`: updates non-secret metadata and HertzBeat
 *   overrides only via shared `inventoryMutations.updateNetworkDevice` (credentials
 *   remain managed on the network-device UI page).
 * - `slide_delete_network_device`: irreversible removal gated by `approval: 'mandatory'`,
 *   reusing `managedInventoryService.deleteNetworkDevice`.
 */

import { inventoryMutations } from '../../../monitoring/hertzbeat/inventory-mutations.js';
import { managedInventoryService } from '../../../monitoring/hertzbeat/inventory-service.js';
import { networkDeviceDatabaseService } from '../../../network-devices/network-device-database-service.js';
import { toolCatalog } from '../../catalog.js';
import { rejectPlaintextCredentialArgs } from '../../credential-guard.js';
import type { AnyAgentTool, ToolResult } from '../../types.js';

function isPositiveInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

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
      hertzbeat_collection_interval: { type: 'number', description: '可选：HertzBeat 采集周期（30-3600 秒）' },
      hertzbeat_monitor_host: { type: 'string', description: '可选：HertzBeat 监控探测覆盖主机（空字符串清除覆盖）' },
      hertzbeat_monitor_port: { type: 'number', description: '可选：HertzBeat 监控探测覆盖端口（1-65535）' },
      approvalId: { type: 'string', description: '可选：经审批通过后服务端签发的审批 ID' },
    },
    required: ['network_device_id'],
  },
  group: 'db_ops',
  requiresApproval: true,
  dangerLevel: 3,
  requiredPermissions: ['network_devices:manage'],
  handler: async (args, context): Promise<ToolResult> => {
    const credentialViolation = rejectPlaintextCredentialArgs(args, {
      allowCredentialRef: false,
      message: '禁止向 Agent Tool 传递网络设备凭据，SNMP/SSH 凭据请在网络设备页面维护',
      nextActions: ['移除凭据参数，或前往网络设备页面维护 SNMP/SSH 凭据'],
    });
    if (credentialViolation) return credentialViolation;

    if (!context?.actor) {
      return { success: false, status: 'error', error: '缺少认证执行上下文', errorCode: 'MISSING_ACTOR' };
    }
    if (context.actor.principalKind === 'service') {
      return { success: false, status: 'error', error: '服务主体禁止直接修改网络设备配置', errorCode: 'SERVICE_ACTOR_DENIED' };
    }
    if (!isPositiveInt(args.network_device_id)) {
      return { success: false, status: 'error', error: 'network_device_id 必须为正整数', errorCode: 'INVALID_ARGUMENTS' };
    }
    const deviceId = args.network_device_id;
    if (context.actor.resourceBoundary && !context.actor.resourceBoundary.networkDeviceIds.includes(deviceId)) {
      return { success: false, status: 'error', error: '目标网络设备超出当前会话资源边界', errorCode: 'RESOURCE_FORBIDDEN' };
    }

    if (args.name !== undefined && (typeof args.name !== 'string' || !args.name.trim())) {
      return { success: false, status: 'error', error: 'name 不能为空', errorCode: 'INVALID_ARGUMENTS' };
    }
    if (args.host !== undefined && (typeof args.host !== 'string' || !args.host.trim())) {
      return { success: false, status: 'error', error: 'host 不能为空', errorCode: 'INVALID_ARGUMENTS' };
    }
    if (args.vendor !== undefined && args.vendor !== 'huawei' && args.vendor !== 'cisco') {
      return { success: false, status: 'error', error: 'vendor 必须是 huawei 或 cisco', errorCode: 'INVALID_ARGUMENTS' };
    }
    for (const key of ['label', 'site', 'model', 'os_version', 'serial_number'] as const) {
      if (args[key] !== undefined && args[key] !== null && typeof args[key] !== 'string') {
        return { success: false, status: 'error', error: `${key} 必须为字符串`, errorCode: 'INVALID_ARGUMENTS' };
      }
    }
    for (const key of ['snmp_port', 'ssh_port'] as const) {
      if (args[key] !== undefined && (typeof args[key] !== 'number' || !Number.isInteger(args[key]) || args[key] < 1 || args[key] > 65535)) {
        return { success: false, status: 'error', error: `${key} 必须是 1-65535 之间的整数`, errorCode: 'INVALID_ARGUMENTS' };
      }
    }
    if (args.collection_enabled !== undefined && typeof args.collection_enabled !== 'boolean') {
      return { success: false, status: 'error', error: 'collection_enabled 必须为布尔值', errorCode: 'INVALID_ARGUMENTS' };
    }
    if (args.hertzbeat_collection_interval !== undefined
      && (typeof args.hertzbeat_collection_interval !== 'number'
        || !Number.isInteger(args.hertzbeat_collection_interval)
        || args.hertzbeat_collection_interval < 30
        || args.hertzbeat_collection_interval > 3600)) {
      return { success: false, status: 'error', error: 'hertzbeat_collection_interval 必须是 30-3600 之间的整数', errorCode: 'INVALID_ARGUMENTS' };
    }
    if (args.hertzbeat_monitor_host !== undefined
      && args.hertzbeat_monitor_host !== null
      && (typeof args.hertzbeat_monitor_host !== 'string' || args.hertzbeat_monitor_host.trim().length > 253)) {
      return { success: false, status: 'error', error: 'hertzbeat_monitor_host 必须为有效主机名或空字符串', errorCode: 'INVALID_ARGUMENTS' };
    }
    if (args.hertzbeat_monitor_port !== undefined
      && args.hertzbeat_monitor_port !== null
      && (typeof args.hertzbeat_monitor_port !== 'number'
        || !Number.isInteger(args.hertzbeat_monitor_port)
        || args.hertzbeat_monitor_port < 1
        || args.hertzbeat_monitor_port > 65535)) {
      return { success: false, status: 'error', error: 'hertzbeat_monitor_port 必须是 1-65535 之间的整数', errorCode: 'INVALID_ARGUMENTS' };
    }

    const body: Record<string, unknown> = {};
    const updatedFields: string[] = [];
    if (typeof args.name === 'string') { body.name = args.name.trim(); updatedFields.push('name'); }
    if (typeof args.host === 'string') { body.host = args.host.trim().toLowerCase(); updatedFields.push('host'); }
    if (args.vendor !== undefined) { body.vendor = args.vendor; updatedFields.push('vendor'); }
    if (args.label !== undefined) { body.label = args.label; updatedFields.push('label'); }
    if (args.site !== undefined) { body.site = args.site; updatedFields.push('site'); }
    if (args.model !== undefined) { body.model = args.model; updatedFields.push('model'); }
    if (args.os_version !== undefined) { body.os_version = args.os_version; updatedFields.push('os_version'); }
    if (args.serial_number !== undefined) { body.serial_number = args.serial_number; updatedFields.push('serial_number'); }
    if (args.snmp_port !== undefined) { body.snmp_port = args.snmp_port; updatedFields.push('snmp_port'); }
    if (args.ssh_port !== undefined) { body.ssh_port = args.ssh_port; updatedFields.push('ssh_port'); }
    if (args.collection_enabled !== undefined) { body.collectionEnabled = args.collection_enabled; updatedFields.push('collection_enabled'); }
    if (args.hertzbeat_collection_interval !== undefined) { body.hertzbeat_collection_interval = args.hertzbeat_collection_interval; updatedFields.push('hertzbeat_collection_interval'); }
    if (args.hertzbeat_monitor_host !== undefined) { body.hertzbeat_monitor_host = args.hertzbeat_monitor_host; updatedFields.push('hertzbeat_monitor_host'); }
    if (args.hertzbeat_monitor_port !== undefined) { body.hertzbeat_monitor_port = args.hertzbeat_monitor_port; updatedFields.push('hertzbeat_monitor_port'); }

    if (updatedFields.length === 0) {
      return {
        success: false,
        status: 'error',
        error: '请提供至少一个要更新的字段',
        errorCode: 'NO_UPDATE_FIELDS',
      };
    }

    try {
      const mutation = await inventoryMutations.updateNetworkDevice({
        id: deviceId,
        body,
        actorUserId: context.actor.userId,
      });

      if (!mutation.success) {
        const errorCode = mutation.error === '网络设备不存在'
          ? 'NETWORK_DEVICE_NOT_FOUND'
          : mutation.error && /^[A-Z][A-Z0-9_]{2,}$/.test(mutation.error)
            ? mutation.error
            : 'UPDATE_NETWORK_DEVICE_FAILED';
        return {
          success: false,
          status: 'error',
          error: mutation.error === 'MANAGED_MONITOR_IDENTITY_LOCKED'
            ? '设备已绑定 HertzBeat 监控任务，无法修改 host、snmp_port 或 vendor'
            : `更新网络设备失败：${mutation.error ?? 'UPDATE_NETWORK_DEVICE_FAILED'}`,
          errorCode,
          details: { networkDeviceId: deviceId, statusCode: mutation.statusCode },
          next_actions: ['核对网络设备参数及监控绑定状态后重试'],
        };
      }

      const hertzbeat = mutation.hertzbeat ?? { synced: false, syncStatus: 'none' as const };
      const nextActions: string[] = [];
      if (hertzbeat.warning) {
        nextActions.push(`网络设备已更新，但 HertzBeat 同步提示 ${hertzbeat.warning}`);
      }

      return {
        success: true,
        status: 'success',
        data: {
          networkDeviceId: deviceId,
          updatedFields,
          hertzbeat,
        },
        summary: `✅ 成功更新网络设备 ID ${deviceId} 配置：${updatedFields.join(', ')}`,
        details: { networkDeviceId: deviceId, updatedFields, hertzbeat },
        next_actions: nextActions,
      };
    } catch {
      return {
        success: false,
        status: 'error',
        error: '更新网络设备失败',
        errorCode: 'UPDATE_NETWORK_DEVICE_FAILED',
        details: { networkDeviceId: deviceId, retryable: false },
        next_actions: ['请核对网络设备状态后再操作'],
      };
    }
  },
};

export const deleteNetworkDeviceTool: AnyAgentTool = {
  name: 'slide_delete_network_device',
  description: '不可逆删除已纳管网络设备（强制人工单次审批），复用受控删除、资源关联保护与 HertzBeat 远端清理流程',
  parameters: {
    type: 'object',
    properties: {
      network_device_id: { type: 'number', description: '待删除的网络设备 ID' },
      delete_remote: {
        type: 'boolean',
        description: '是否同步删除 HertzBeat 远端监控任务，默认 true',
        default: true,
      },
      force_local: {
        type: 'boolean',
        description: '默认 false。仅在远端监控删除失败且返回 forceLocalAllowed=true 后，经人工二次确认方可显式设为 true',
        default: false,
      },
      approvalId: { type: 'string', description: '可选：经审批通过后服务端签发的审批 ID' },
    },
    required: ['network_device_id'],
  },
  group: 'db_ops',
  requiresApproval: true,
  dangerLevel: 4,
  requiredPermissions: ['network_devices:manage'],
  handler: async (args, context): Promise<ToolResult> => {
    const credentialViolation = rejectPlaintextCredentialArgs(args, { allowCredentialRef: false });
    if (credentialViolation) return credentialViolation;

    if (!context?.actor) {
      return { success: false, status: 'error', error: '缺少认证执行上下文', errorCode: 'MISSING_ACTOR' };
    }
    if (context.actor.principalKind === 'service') {
      return { success: false, status: 'error', error: '服务主体禁止删除网络设备', errorCode: 'SERVICE_ACTOR_DENIED' };
    }
    if (!isPositiveInt(args.network_device_id)) {
      return { success: false, status: 'error', error: 'network_device_id 必须为正整数', errorCode: 'INVALID_ARGUMENTS' };
    }
    if (args.delete_remote !== undefined && typeof args.delete_remote !== 'boolean') {
      return { success: false, status: 'error', error: 'delete_remote 必须为布尔值', errorCode: 'INVALID_ARGUMENTS' };
    }
    if (args.force_local !== undefined && typeof args.force_local !== 'boolean') {
      return { success: false, status: 'error', error: 'force_local 必须为布尔值', errorCode: 'INVALID_ARGUMENTS' };
    }

    const deviceId = args.network_device_id;
    if (context.actor.resourceBoundary && !context.actor.resourceBoundary.networkDeviceIds.includes(deviceId)) {
      return { success: false, status: 'error', error: '目标网络设备超出当前会话资源边界', errorCode: 'RESOURCE_FORBIDDEN' };
    }

    const deleteRemote = args.delete_remote !== false;
    const forceLocal = args.force_local === true;

    try {
      const outcome = await managedInventoryService.deleteNetworkDevice(
        deviceId,
        { deleteRemote, forceLocal },
        (targetId) => networkDeviceDatabaseService.deleteDevice(targetId, context.actor!.userId),
      );

      if (!outcome.success) {
        const nextActions: string[] = [];
        if (outcome.forceLocalAllowed) {
          nextActions.push('HertzBeat 远端监控删除失败；若确认远端不可达且可接受手工清理远端任务，可由人工重新审批后以 force_local=true 强制仅删本地记录');
        } else if (outcome.error === 'NETWORK_DEVICE_HAS_RELATIONS') {
          nextActions.push('该网络设备仍存在有效拓扑关联关系，请先解除关联后再删除');
        } else if (outcome.error === 'HERTZBEAT_ALERT_RULE_BOUND') {
          nextActions.push('该监控任务仍绑定了告警规则，请先解绑对应告警规则后再删除');
        } else {
          nextActions.push('核对网络设备状态与关联关系后再操作');
        }
        return {
          success: false,
          status: 'error',
          error: `删除网络设备失败：${outcome.error ?? 'DELETE_NETWORK_DEVICE_FAILED'}`,
          errorCode: outcome.error === '网络设备不存在' ? 'NETWORK_DEVICE_NOT_FOUND' : (outcome.error ?? 'DELETE_NETWORK_DEVICE_FAILED'),
          data: {
            networkDeviceId: deviceId,
            ...(outcome.forceLocalAllowed ? { forceLocalAllowed: true } : {}),
          },
          details: {
            networkDeviceId: deviceId,
            statusCode: outcome.statusCode,
            forceLocalAllowed: Boolean(outcome.forceLocalAllowed),
          },
          next_actions: nextActions,
        };
      }

      return {
        success: true,
        status: 'success',
        data: {
          networkDeviceId: deviceId,
          deleted: true,
          deleteRemote,
          forceLocal,
        },
        artifacts: { networkDeviceId: deviceId },
        summary: `✅ 已删除网络设备 ID ${deviceId}（delete_remote=${deleteRemote}）`,
        details: { networkDeviceId: deviceId, deleteRemote, forceLocal },
        next_actions: [],
      };
    } catch {
      return {
        success: false,
        status: 'error',
        error: '删除网络设备失败或平台暂不可用，请先核对设备状态',
        errorCode: 'DELETE_NETWORK_DEVICE_FAILED',
        details: { networkDeviceId: deviceId, retryable: false },
        next_actions: ['先核对网络设备列表，确认结果前不要盲目重放'],
      };
    }
  },
};

export const networkDeviceCrudTools = [
  updateNetworkDeviceTool,
  deleteNetworkDeviceTool,
];

toolCatalog.registerAll(networkDeviceCrudTools);
