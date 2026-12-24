import { authorizePolicyTarget, type AuthorizedTarget, type TargetDnsLookup } from './target-policy-core.js';

export type DatabaseTargetReason =
  | 'DB_TARGET_INVALID_HOST'
  | 'DB_TARGET_INVALID_PORT'
  | 'DB_TARGET_PORT_DENIED'
  | 'DB_TARGET_DNS_FAILED'
  | 'DB_TARGET_ADDRESS_DENIED'
  | 'DB_TARGET_POLICY_NOT_CONFIGURED';

export class DatabaseTargetPolicyError extends Error {
  constructor(readonly reasonCode: DatabaseTargetReason) {
    super(reasonCode);
    this.name = 'DatabaseTargetPolicyError';
  }
}

export type DatabaseDnsLookup = TargetDnsLookup;
export type AuthorizedDatabaseTarget = AuthorizedTarget;

const REASONS = {
  invalidHost: 'DB_TARGET_INVALID_HOST',
  invalidPort: 'DB_TARGET_INVALID_PORT',
  dnsFailed: 'DB_TARGET_DNS_FAILED',
  addressDenied: 'DB_TARGET_ADDRESS_DENIED',
} as const;

export async function authorizeDatabaseTarget(
  input: { host: string; port: number; dbType: string },
  options: {
    allowedCidrs?: string;
    allowedPorts?: readonly number[];
    production?: boolean;
    allowManagedLoopback?: boolean;
    allowManagedPort?: boolean;
    lookup?: DatabaseDnsLookup;
  } = {},
): Promise<AuthorizedDatabaseTarget> {
  const production = options.production ?? process.env.NODE_ENV === 'production';
  return authorizePolicyTarget(input, {
    eventType: 'database_target_denied',
    reasons: REASONS,
    createError: (reasonCode) => new DatabaseTargetPolicyError(reasonCode),
    allowManagedLoopback: Boolean(options.allowManagedLoopback) && !production,
    lookup: options.lookup,
  });
}
