import { authorizePolicyTarget, type AuthorizedTarget, type TargetDnsLookup } from './target-policy-core.js';

/** Stable denial reasons deliberately contain no target or credential data. */
export type NetworkDeviceTargetReason =
  | 'SNMP_TARGET_INVALID_HOST'
  | 'SNMP_TARGET_INVALID_PORT'
  | 'SNMP_TARGET_PORT_DENIED'
  | 'SNMP_TARGET_DNS_FAILED'
  | 'SNMP_TARGET_ADDRESS_DENIED'
  | 'SNMP_TARGET_POLICY_NOT_CONFIGURED';

export class NetworkDeviceTargetPolicyError extends Error {
  constructor(readonly reasonCode: NetworkDeviceTargetReason) {
    super(reasonCode);
    this.name = 'NetworkDeviceTargetPolicyError';
  }
}

export type NetworkDeviceDnsLookup = TargetDnsLookup;
export type AuthorizedNetworkDeviceTarget = AuthorizedTarget;

const REASONS = {
  invalidHost: 'SNMP_TARGET_INVALID_HOST',
  invalidPort: 'SNMP_TARGET_INVALID_PORT',
  dnsFailed: 'SNMP_TARGET_DNS_FAILED',
  addressDenied: 'SNMP_TARGET_ADDRESS_DENIED',
} as const;

export async function authorizeNetworkDeviceTarget(
  input: { host: string; port: number } | null | undefined,
  options: {
    allowedCidrs?: string;
    allowedPorts?: readonly number[];
    production?: boolean;
    lookup?: NetworkDeviceDnsLookup;
  } = {},
): Promise<AuthorizedNetworkDeviceTarget> {
  return authorizePolicyTarget(input, {
    eventType: 'network_device_target_denied',
    reasons: REASONS,
    createError: (reasonCode) => new NetworkDeviceTargetPolicyError(reasonCode),
    strictHostname: true,
    lookup: options.lookup,
  });
}
