import type { ToolResult } from '../tools/types.js';
import { authorizeDatabaseScanTarget, type DatabaseScanRequest } from './database-network-scan-policy.js';
import { agentSandboxConfigService } from './agent-sandbox-config-service.js';
import { agentExecutionConfigService } from './agent-execution-config-service.js';
import { sandboxClient } from './sandbox-client.js';
import { runDirectDatabaseScan, type DirectEndpointProber } from './direct-database-scanner.js';

interface SandboxScanClient { configured(): boolean; status(signal?: AbortSignal): Promise<unknown>; scanDatabaseEndpoints(request: DatabaseScanRequest, signal?: AbortSignal): Promise<unknown>; }
interface SandboxConfigReader { get(): Promise<{ enabled: boolean; reasonCode: string }>; }
interface ExecutionConfigReader { get(): Promise<{ restrictedNetworkEnabled: boolean; directScanAllowedCidrs?: readonly string[]; reasonCode: string }>; }
interface ScanResult { jobId: string; exitCode: number | null; timedOut: boolean; outputTruncated: boolean; stdout: string; stderr: string; }

const failure = (errorCode: string): ToolResult<Record<string, unknown>> => ({ success: false, errorCode, error: 'Database network scan denied' });

function parseEndpoints(stdout: string): Array<Record<string, unknown>> {
  const results: Array<Record<string, unknown>> = [];
  for (const line of stdout.split(/\r?\n/)) {
    const match = /^Host:\s+(\S+).*?Ports:\s+(.+)$/.exec(line.trim());
    if (!match) continue;
    for (const entry of match[2].split(/,\s*/)) {
      const fields = entry.split('/');
      const port = Number(fields[0]);
      if (Number.isInteger(port) && fields[1] === 'open') results.push({ host: match[1], port, databaseType: fields[4] || 'unknown', state: 'open' });
    }
  }
  return results;
}

const validScanResult = (v: unknown): v is ScanResult => Boolean(
  v && typeof v === 'object' && typeof (v as any).jobId === 'string' && (typeof (v as any).exitCode === 'number' || (v as any).exitCode === null)
  && typeof (v as any).timedOut === 'boolean' && typeof (v as any).outputTruncated === 'boolean' && typeof (v as any).stdout === 'string' && typeof (v as any).stderr === 'string',
);

const isSandboxDaemonIsolated = (daemon: unknown): boolean => Boolean(
  daemon && typeof daemon === 'object' && (daemon as any).reachable === true
  && ((daemon as any).rootless === true || (daemon as any).vmIsolated === true),
);

export class DatabaseNetworkScanService {
  constructor(
    private readonly sandboxConfig: SandboxConfigReader,
    private readonly sandbox: SandboxScanClient,
    private readonly executionConfig: ExecutionConfigReader,
    private readonly policyOptions: {
      allowedCidrs?: readonly string[];
      production?: boolean;
      directAllowedCidrs?: readonly string[];
      directProber?: DirectEndpointProber;
      envProvider?: () => NodeJS.ProcessEnv;
    } = {},
  ) {}

  private async resolveDirectAllowedCidrs(): Promise<readonly string[] | undefined> {
    if (this.policyOptions.directAllowedCidrs !== undefined) return this.policyOptions.directAllowedCidrs;
    const merged: string[] = [];
    const execState = await this.executionConfig.get().catch(() => null);
    if (Array.isArray(execState?.directScanAllowedCidrs)) {
      for (const entry of execState.directScanAllowedCidrs) {
        if (typeof entry === 'string' && entry.trim()) merged.push(entry.trim());
      }
    }
    const raw = (this.policyOptions.envProvider ?? (() => process.env))().SLIDE_AGENT_DIRECT_SCAN_ALLOWED_CIDRS;
    if (typeof raw === 'string' && raw.trim()) {
      for (const entry of raw.split(',').map((item) => item.trim()).filter(Boolean)) merged.push(entry);
    }
    const deduped = [...new Set(merged)];
    return deduped.length > 0 ? deduped : undefined;
  }

  private async tryDirectScan(input: DatabaseScanRequest, signal?: AbortSignal): Promise<ToolResult<Record<string, unknown>> | null> {
    const directAllowedCidrs = await this.resolveDirectAllowedCidrs();
    if (directAllowedCidrs === undefined) return null;
    let directTarget;
    try { directTarget = authorizeDatabaseScanTarget(input, { allowedCidrs: directAllowedCidrs, production: true }); }
    catch (error) { return failure(error instanceof Error ? error.message : 'SCAN_CIDR_DENIED'); }
    const directResult = await runDirectDatabaseScan(directTarget, { prober: this.policyOptions.directProber, signal });
    return { success: true, data: directResult as unknown as Record<string, unknown> };
  }

  async scan(input: DatabaseScanRequest, options?: { signal?: AbortSignal }): Promise<ToolResult<Record<string, unknown>>> {
    let target;
    try { target = authorizeDatabaseScanTarget(input, this.policyOptions); }
    catch (error) { return failure(error instanceof Error ? error.message : 'SCAN_INPUT_INVALID'); }
    const sandboxState = await this.sandboxConfig.get();
    if (!sandboxState.enabled) return (await this.tryDirectScan(input, options?.signal)) ?? failure(sandboxState.reasonCode);
    // Sandbox mode is enabled: never downgrade past an explicit restricted-network kill-switch or sandbox security policy check.
    if (!(await this.executionConfig.get()).restrictedNetworkEnabled) return failure('SANDBOX_NETWORK_DISABLED');
    if (!this.sandbox.configured()) return (await this.tryDirectScan(input, options?.signal)) ?? failure('SANDBOX_UNAVAILABLE');
    try {
      const status = await this.sandbox.status(AbortSignal.timeout(4000)) as Record<string, any>;
      if (status?.status !== 'ok' || !isSandboxDaemonIsolated(status.daemon) || status.policy?.network !== 'restricted') {
        return failure('SANDBOX_NETWORK_NOT_READY');
      }
      const result = await this.sandbox.scanDatabaseEndpoints(
        { cidr: target.cidr, profile: target.profile, ...(input.ports !== undefined ? { ports: target.ports } : {}) },
        AbortSignal.timeout(125_000),
      );
      if (!validScanResult(result)) return failure('NETWORK_SCAN_FAILED');
      if (result.timedOut) return failure('NETWORK_SCAN_TIMEOUT');
      if (result.exitCode !== 0) return failure('NETWORK_SCAN_FAILED');
      const endpoints = parseEndpoints(result.stdout);
      return {
        success: true,
        data: {
          scanId: result.jobId, scanMode: 'sandbox', status: 'completed', cidr: target.cidr, profile: target.profile,
          hostsWithOpenPorts: new Set(endpoints.map((e) => e.host)).size, openPorts: endpoints.length,
          results: endpoints, outputTruncated: result.outputTruncated,
        },
      };
    } catch (error) {
      if (error instanceof DOMException && (error.name === 'TimeoutError' || error.name === 'AbortError')) return failure('NETWORK_SCAN_TIMEOUT');
      return failure('SANDBOX_UNAVAILABLE');
    }
  }
}

export const databaseNetworkScanService = new DatabaseNetworkScanService(agentSandboxConfigService, sandboxClient, agentExecutionConfigService);
