/** API process listen target and health probe resolution (PORT -> BACKEND_PORT -> API_PORT -> 3000). */
export const API_BIND_HOST = '0.0.0.0';

export interface ApiProbeTarget { bindHost: string; port?: number; probeUrl?: string; error?: string; }
interface RecordedBind { address: string; port: number; }
interface ApiListener {
  listen(options: { port: number; host: string }): Promise<unknown>;
  server: { address(): string | { address: string; port: number } | null };
}

let recordedBind: RecordedBind | undefined;

export function resolveApiListenPort(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.PORT || env.BACKEND_PORT || env.API_PORT || '3000';
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`无效的 API 监听端口：${raw}`);
  return port;
}

export function probeHostForBindAddress(address: string): string {
  return address === '0.0.0.0' || address === '::' || address === '::0' || address === '[::]' ? 'localhost' : address;
}

export function apiHealthProbeUrl(address: string, port: number): string {
  const host = probeHostForBindAddress(address);
  return `http://${host.includes(':') && !host.startsWith('[') ? `[${host}]` : host}:${port}/api/health`;
}

export function noteApiBoundAddress(address: string, port: number): void { recordedBind = { address, port }; }
export function resetRecordedApiBind(): void { recordedBind = undefined; }

export function readApiProbe(env: NodeJS.ProcessEnv = process.env): ApiProbeTarget {
  if (recordedBind) {
    return { bindHost: recordedBind.address, port: recordedBind.port, probeUrl: apiHealthProbeUrl(recordedBind.address, recordedBind.port) };
  }
  try {
    const port = resolveApiListenPort(env);
    return { bindHost: API_BIND_HOST, port, probeUrl: apiHealthProbeUrl(API_BIND_HOST, port) };
  } catch (error: unknown) {
    return { bindHost: API_BIND_HOST, error: error instanceof Error ? error.message : String(error) };
  }
}

export async function bindApiListener(server: ApiListener, env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const requested = resolveApiListenPort(env);
  await server.listen({ port: requested, host: API_BIND_HOST });
  const bound = server.server.address();
  if (bound && typeof bound === 'object') { noteApiBoundAddress(bound.address, bound.port); return bound.port; }
  noteApiBoundAddress(API_BIND_HOST, requested);
  return requested;
}
