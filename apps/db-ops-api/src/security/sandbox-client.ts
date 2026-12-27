import { createHmac, randomUUID } from 'node:crypto';

export interface SandboxExecutionRequest {
  runtime: string; command: string[]; networkMode?: 'restricted';
  files?: Array<{ path: string; contentBase64: string }>; env?: Record<string, string>; timeoutMs?: number;
}
export interface DatabaseNetworkScanRequest { cidr: string; profile: string; ports?: readonly number[]; }

async function parseResponse(response: Response, failureCode: string): Promise<unknown> {
  if (!response.ok) { await response.body?.cancel().catch(() => undefined); throw new Error(`${failureCode}:${response.status}`); }
  try { return await response.json(); } catch { throw new Error('SANDBOX_RESPONSE_INVALID'); }
}

export class SandboxClient {
  constructor(
    private readonly baseUrl = process.env.SANDBOX_CONTROLLER_URL || '',
    private readonly hmacKey = process.env.SANDBOX_CONTROLLER_SECRET || '',
  ) {}

  configured(): boolean { return this.baseUrl.startsWith('http://') && this.hmacKey.length >= 32; }
  execute(request: SandboxExecutionRequest, signal?: AbortSignal): Promise<unknown> { return this.signedRequest('/v1/jobs', 'SANDBOX_REQUEST_FAILED', request, signal); }
  scanDatabaseEndpoints(request: DatabaseNetworkScanRequest, signal?: AbortSignal): Promise<unknown> { return this.signedRequest('/v1/network-scans', 'SANDBOX_REQUEST_FAILED', request, signal); }
  status(signal?: AbortSignal): Promise<unknown> { return this.signedRequest('/v1/status', 'SANDBOX_STATUS_FAILED', undefined, signal); }

  private async signedRequest(path: string, failureCode: string, payload: unknown, signal?: AbortSignal): Promise<unknown> {
    if (!this.configured()) throw new Error('SANDBOX_CLIENT_NOT_CONFIGURED');
    const body = payload === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(payload));
    const timestamp = String(Date.now()), nonce = randomUUID();
    const signature = createHmac('sha256', this.hmacKey).update(timestamp).update('.').update(nonce).update('.').update(body).digest('hex');
    const headers: Record<string, string> = { 'x-slide-timestamp': timestamp, 'x-slide-nonce': nonce, 'x-slide-signature': signature };
    if (payload !== undefined) headers['content-type'] = 'application/json';
    const response = await fetch(new URL(path, this.baseUrl), { ...(payload === undefined ? {} : { method: 'POST', body }), headers, signal });
    return parseResponse(response, failureCode);
  }
}

export const sandboxClient = new SandboxClient();
