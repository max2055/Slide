import type { AnyAgentTool, ToolResult } from '../types.js';
import { toolCatalog } from '../catalog.js';
import { buildOversizedChatToolResult, fitsChatToolResultBudget } from '../tool-result-budget.js';
import { instanceDatabaseService } from '../../instance-database-service.js';
import { canReadResource } from '../../resources/resource-service.js';
import { databaseNetworkScanService } from '../../security/database-network-scan-service.js';

export const discoverDatabaseEndpointsTool: AnyAgentTool = {
  name: 'discover_database_endpoints',
  description: '在预配置的受限网络或白名单 CIDR（SLIDE_AGENT_DIRECT_SCAN_ALLOWED_CIDRS）中发现网段内开放的数据库端口与协议特征，并标注哪些端点已被 Slide 纳管；仅执行固定数据库端口探测，不接受任意命令或镜像。首次调用若返回 approvalId，审批通过后必须在相同网段和 profile 的重试中携带该 ID。',
  parameters: {
    type: 'object',
    properties: {
      cidr: { type: 'string', description: '待扫描的 IPv4 CIDR，例如 10.17.12.0/24' },
      profile: { type: 'string', enum: ['common_databases'], description: '预置数据库端口集合' },
      approvalId: { type: 'string', description: '首次调用返回的服务端审批 ID；审批通过后重试时携带' },
    },
    required: ['cidr', 'profile'],
  },
  requiredPermissions: ['network:discover'],
  requiresApproval: true,
  dangerLevel: 4,
  readOnly: false,
  group: 'agent_security',
  handler: async (args, context): Promise<ToolResult> => {
    const actor = context?.actor;
    if (actor?.principalKind === 'service') {
      return { success: false, status: 'error', errorCode: 'SERVICE_ACTOR_DENIED', error: '服务主体禁止直接发起网段数据库扫描' };
    }
    if (actor?.resourceBoundary) {
      return { success: false, status: 'error', errorCode: 'RESOURCE_BOUNDARY_DENIED', error: '受限委派会话禁止发起网段数据库扫描' };
    }
    const scanRequest = { cidr: args.cidr as string, profile: args.profile as string };
    const result = context?.signal
      ? await databaseNetworkScanService.scan(scanRequest, { signal: context.signal })
      : await databaseNetworkScanService.scan(scanRequest);
    if (!result.success || !actor || !result.data || !Array.isArray((result.data as any).results)) {
      return result;
    }
    const rawResults = (result.data as { results: Array<Record<string, unknown>> }).results;
    let enriched: Array<Record<string, unknown>> = rawResults;
    let managedCount: number | null = null;
    let unmanagedCount: number | null = null;
    let correlationUnavailable = false;
    try {
      const existing = await instanceDatabaseService.getManagedInstances();
      const visibleByEndpoint = new Map<string, { id: number; name: string; dbType: string }>();
      for (const inst of existing) {
        if (!canReadResource(actor, { type: 'instance', id: inst.id })) continue;
        visibleByEndpoint.set(`${inst.host.trim().toLowerCase()}:${inst.port}`, {
          id: inst.id,
          name: inst.name,
          dbType: inst.db_type,
        });
      }
      managedCount = 0;
      enriched = rawResults.map((entry) => {
        const host = typeof entry.host === 'string' ? entry.host.trim().toLowerCase() : '';
        const port = Number(entry.port);
        const matched = host && Number.isInteger(port) ? visibleByEndpoint.get(`${host}:${port}`) : undefined;
        if (matched) {
          managedCount! += 1;
          return { ...entry, alreadyManaged: true, managedInstanceId: matched.id, managedInstanceName: matched.name };
        }
        return { ...entry, alreadyManaged: false };
      });
      unmanagedCount = enriched.length - managedCount;
    } catch {
      correlationUnavailable = true;
    }

    const buildCandidate = (items: Array<Record<string, unknown>>, budgetTruncated: boolean): ToolResult => {
      const truncated = Boolean((result.data as any).outputTruncated) || budgetTruncated;
      return {
        ...result,
        status: correlationUnavailable || truncated ? 'warning' : 'success',
        data: {
          ...result.data,
          results: items,
          outputTruncated: truncated,
          ...(budgetTruncated ? { returnedResults: items.length, totalDiscovered: enriched.length } : {}),
          ...(correlationUnavailable ? { inventoryCorrelation: 'unavailable' } : { managedCount, unmanagedCount }),
        },
        summary: correlationUnavailable
          ? `扫描完成：共发现 ${enriched.length} 个开放数据库端口（无法核对已纳管资产列表）`
          : `扫描完成：共发现 ${enriched.length} 个开放数据库端口（已纳管 ${managedCount} 个，未纳管 ${unmanagedCount} 个${budgetTruncated ? `，已按返回预算截断至 ${items.length} 条` : ''}）`,
        next_actions: unmanagedCount && unmanagedCount > 0
          ? ['可使用 slide_batch_add_databases 批量纳管未纳管的数据库实例（通过 Chat 锁形按钮安全签发一次性 credential_ref）']
          : [],
      };
    };

    const full = buildCandidate(enriched, false);
    if (fitsChatToolResultBudget('discover_database_endpoints', full, context?.policyDecision)) return full;
    for (const cap of [64, 32, 16, 8, 4]) {
      if (enriched.length <= cap) continue;
      const candidate = buildCandidate(enriched.slice(0, cap), true);
      if (fitsChatToolResultBudget('discover_database_endpoints', candidate, context?.policyDecision)) return candidate;
    }
    return buildOversizedChatToolResult(
      'discover_database_endpoints',
      'NETWORK_SCAN_RESULT_TOO_LARGE',
      '数据库扫描结果超出 16 KiB 工具返回上限',
      ['请缩小扫描 CIDR 网段范围（如改用 /28 或 /30）后重试'],
      context?.policyDecision,
    );
  },
};

toolCatalog.register(discoverDatabaseEndpointsTool);
