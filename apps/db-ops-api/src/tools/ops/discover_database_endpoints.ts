import type { AnyAgentTool, ToolResult } from '../types.js';
import { toolCatalog } from '../catalog.js';
import { buildOversizedChatToolResult, fitsChatToolResultBudget } from '../tool-result-budget.js';
import { toolOutputSpillStore } from '../tool-output-spill.js';
import { instanceDatabaseService } from '../../instance-database-service.js';
import { serverDatabaseService } from '../../server-database-service.js';
import { canReadResource } from '../../resources/resource-service.js';
import { databaseNetworkScanService } from '../../security/database-network-scan-service.js';

export const discoverDatabaseEndpointsTool: AnyAgentTool = {
  name: 'discover_database_endpoints',
  description: '在预配置的受限沙箱网络或白名单 CIDR（系统设置「Agent 安全 → 直连网段扫描白名单」或 SLIDE_AGENT_DIRECT_SCAN_ALLOWED_CIDRS）中扫描目标网段开放的数据库端口（及可选 SSH 22 端口与自定义端口），并自动对照 Slide 已纳管数据库/服务器资产列表',
  parameters: {
    type: 'object',
    properties: {
      cidr: { type: 'string', description: '待扫描的 IPv4 CIDR，例如 10.17.12.0/24（掩码不小于 /24）' },
      profile: { type: 'string', enum: ['common_databases', 'databases_and_ssh'], description: '扫描端口集合：common_databases（8 个常见数据库端口）或 databases_and_ssh（同时扫描 SSH 22 端口以发现待引导服务器）' },
      ports: {
        type: 'array',
        description: '可选：附加自定义探测端口列表（1-65535，与 profile 合并后最多 32 个端口），例如非标数据库端口 [3307, 5433, 1522]',
        items: { type: 'number', minimum: 1, maximum: 65535 },
      },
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
    const scanRequest = {
      cidr: args.cidr as string,
      profile: args.profile as string,
      ...(args.ports !== undefined ? { ports: args.ports as number[] } : {}),
    };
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
    let unmanagedSshCount = 0;
    let unmanagedDbCount = 0;
    let correlationUnavailable = false;
    try {
      const [existingInstances, existingServers] = await Promise.all([
        instanceDatabaseService.getManagedInstances(),
        serverDatabaseService.getAllServers({ strict: false }).catch(() => []),
      ]);
      const visibleDbByEndpoint = new Map<string, { id: number; name: string; dbType: string }>();
      for (const inst of existingInstances) {
        if (!canReadResource(actor, { type: 'instance', id: inst.id })) continue;
        visibleDbByEndpoint.set(`${inst.host.trim().toLowerCase()}:${inst.port}`, {
          id: inst.id,
          name: inst.name,
          dbType: inst.db_type,
        });
      }
      const visibleServerByEndpoint = new Map<string, { id: number; label: string; osType: string }>();
      for (const srv of existingServers) {
        if (!canReadResource(actor, { type: 'server', id: srv.id })) continue;
        visibleServerByEndpoint.set(`${srv.host.trim().toLowerCase()}:${srv.port}`, {
          id: srv.id,
          label: srv.label || srv.host,
          osType: srv.os_type,
        });
      }
      managedCount = 0;
      enriched = rawResults.map((entry) => {
        const host = typeof entry.host === 'string' ? entry.host.trim().toLowerCase() : '';
        const port = Number(entry.port);
        const isSsh = entry.databaseType === 'ssh' || port === 22;
        if (isSsh) {
          const matchedSrv = host && Number.isInteger(port) ? visibleServerByEndpoint.get(`${host}:${port}`) : undefined;
          if (matchedSrv) {
            managedCount! += 1;
            return { ...entry, serviceType: 'ssh', alreadyManaged: true, managedServerId: matchedSrv.id, managedServerName: matchedSrv.label };
          }
          unmanagedSshCount += 1;
          return { ...entry, serviceType: 'ssh', alreadyManaged: false };
        }
        const matched = host && Number.isInteger(port) ? visibleDbByEndpoint.get(`${host}:${port}`) : undefined;
        if (matched) {
          managedCount! += 1;
          return { ...entry, serviceType: 'database', alreadyManaged: true, managedInstanceId: matched.id, managedInstanceName: matched.name };
        }
        unmanagedDbCount += 1;
        return { ...entry, serviceType: 'database', alreadyManaged: false };
      });
      unmanagedCount = enriched.length - managedCount;
    } catch {
      correlationUnavailable = true;
    }

    const nextActions: string[] = [];
    if (unmanagedSshCount > 0) {
      nextActions.push(`发现 ${unmanagedSshCount} 台未纳管 SSH 主机，可使用 slide_batch_bootstrap_servers_readonly_user 批量创建只读账号、纳管服务器并自动盘点宿主机运行的数据库进程`);
    }
    if (unmanagedDbCount > 0) {
      nextActions.push(`发现 ${unmanagedDbCount} 个未纳管数据库端口，可使用 slide_batch_add_databases 批量纳管`);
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
          ...(correlationUnavailable ? { inventoryCorrelation: 'unavailable' } : { managedCount, unmanagedCount, unmanagedDbCount, unmanagedSshCount }),
        },
        summary: correlationUnavailable
          ? `扫描完成：共发现 ${enriched.length} 个开放端口（无法核对已纳管资产列表）`
          : `扫描完成：共发现 ${enriched.length} 个开放端口（已纳管 ${managedCount} 个，未纳管 ${unmanagedCount} 个${unmanagedSshCount > 0 ? `，含 ${unmanagedSshCount} 台未纳管 SSH 主机` : ''}${budgetTruncated ? `，已按返回预算截断至 ${items.length} 条` : ''}）`,
        next_actions: nextActions,
      };
    };

    const full = buildCandidate(enriched, false);
    if (fitsChatToolResultBudget('discover_database_endpoints', full, context?.policyDecision)) return full;

    const spill = actor && context?.sessionId
      ? toolOutputSpillStore.save({
        actorId: actor.userId,
        sessionId: context.sessionId,
        toolName: 'discover_database_endpoints',
        content: JSON.stringify({
          cidr: (result.data as any).cidr,
          profile: (result.data as any).profile,
          totalDiscovered: enriched.length,
          managedCount,
          unmanagedCount,
          unmanagedSshCount,
          unmanagedDbCount,
          results: enriched,
        }, null, 2),
      })
      : null;

    const attachSpill = (candidate: ToolResult): ToolResult => {
      if (!spill) return candidate;
      return {
        ...candidate,
        data: {
          ...(candidate.data as Record<string, unknown>),
          spillId: spill.spillId,
          spillTotalChars: spill.totalChars,
        },
        summary: `${candidate.summary}；完整清单已保存至 ${spill.spillId}，可直接调用 slide_read_tool_output 分段读取，无需拆分网段重扫`,
        next_actions: [
          `调用 slide_read_tool_output(spillId="${spill.spillId}", offset=0, limit=6000) 查看完整 ${enriched.length} 条扫描结果，切勿拆分网段重复扫描`,
          ...(candidate.next_actions ?? []),
        ],
      };
    };

    for (const cap of [64, 32, 16, 8, 4]) {
      if (enriched.length <= cap) continue;
      const candidate = attachSpill(buildCandidate(enriched.slice(0, cap), true));
      if (fitsChatToolResultBudget('discover_database_endpoints', candidate, context?.policyDecision)) return candidate;
    }
    if (spill) {
      const spillOnly: ToolResult = {
        success: true,
        status: 'warning',
        data: {
          scanId: (result.data as any).scanId,
          cidr: (result.data as any).cidr,
          totalDiscovered: enriched.length,
          managedCount,
          unmanagedCount,
          unmanagedSshCount,
          unmanagedDbCount,
          outputTruncated: true,
          spillId: spill.spillId,
          spillTotalChars: spill.totalChars,
          results: [],
        },
        summary: `扫描完成：共发现 ${enriched.length} 个开放端口，结果已落盘至 ${spill.spillId}，请调用 slide_read_tool_output 分段读取`,
        next_actions: [`调用 slide_read_tool_output(spillId="${spill.spillId}", offset=0, limit=6000) 查看完整扫描结果`],
      };
      if (fitsChatToolResultBudget('discover_database_endpoints', spillOnly, context?.policyDecision)) return spillOnly;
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
