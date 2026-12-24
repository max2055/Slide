import { authorizePolicyTarget, type AuthorizedTarget, type TargetDnsLookup } from './target-policy-core.js';

export type ServerTargetReason =
  | 'SERVER_TARGET_INVALID_HOST'
  | 'SERVER_TARGET_INVALID_PORT'
  | 'SERVER_TARGET_PORT_DENIED'
  | 'SERVER_TARGET_DNS_FAILED'
  | 'SERVER_TARGET_ADDRESS_DENIED'
  | 'SERVER_TARGET_POLICY_NOT_CONFIGURED';

export class ServerTargetPolicyError extends Error {
  constructor(readonly reasonCode: ServerTargetReason) {
    super(reasonCode);
    this.name = 'ServerTargetPolicyError';
  }
}

export type ServerDnsLookup = TargetDnsLookup;
export type AuthorizedServerTarget = AuthorizedTarget;

const REASONS = {
  invalidHost: 'SERVER_TARGET_INVALID_HOST',
  invalidPort: 'SERVER_TARGET_INVALID_PORT',
  dnsFailed: 'SERVER_TARGET_DNS_FAILED',
  addressDenied: 'SERVER_TARGET_ADDRESS_DENIED',
} as const;

export async function authorizeServerTarget(
  input: { host: string; port: number },
  options: {
    allowedCidrs?: string;
    allowedPorts?: readonly number[];
    production?: boolean;
    lookup?: ServerDnsLookup;
  } = {},
): Promise<AuthorizedServerTarget> {
  return authorizePolicyTarget(input, {
    eventType: 'server_target_denied',
    reasons: REASONS,
    createError: (reasonCode) => new ServerTargetPolicyError(reasonCode),
    lookup: options.lookup,
  });
}
