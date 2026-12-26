/** Supported server OS profiles with locale-independent Linux command environments. */
export type SupportedServerOs = 'kylin' | 'rhel' | 'centos';
export interface ServerOsProfile { canonical: SupportedServerOs; label: string; commandEnvironment: 'LC_ALL=C LANG=C'; }

const COMMAND_ENVIRONMENT = 'LC_ALL=C LANG=C' as const;
const PROFILES: Readonly<Record<SupportedServerOs, ServerOsProfile>> = {
  kylin: { canonical: 'kylin', label: 'Kylin OS', commandEnvironment: COMMAND_ENVIRONMENT },
  rhel: { canonical: 'rhel', label: 'Red Hat Enterprise Linux', commandEnvironment: COMMAND_ENVIRONMENT },
  centos: { canonical: 'centos', label: 'CentOS', commandEnvironment: COMMAND_ENVIRONMENT },
};

const VERSION_SUFFIX = '(?:\\s*-?\\s*v?\\d+(?:\\.\\d+)*)?';
const OS_PATTERNS: ReadonlyArray<readonly [SupportedServerOs, RegExp]> = [
  ['kylin', new RegExp(`^kylin(?:\\s+os)?${VERSION_SUFFIX}$`, 'i')],
  ['rhel', new RegExp(`^(?:rhel|redhat|red hat enterprise linux)${VERSION_SUFFIX}$`, 'i')],
  ['centos', new RegExp(`^centos(?:\\s+linux)?${VERSION_SUFFIX}$`, 'i')],
];

export function normalizeServerOs(input: unknown): SupportedServerOs | null {
  if (typeof input !== 'string') return null;
  const normalized = input.trim().toLowerCase().replace(/\s+/g, ' ');
  if (!normalized || normalized.length > 50 || !/^[a-z0-9 ._-]+$/.test(normalized)) return null;
  return OS_PATTERNS.find(([, re]) => re.test(normalized))?.[0] ?? null;
}

export const isSupportedServerOs = (input: unknown): input is string => normalizeServerOs(input) !== null;
export const getServerOsProfile = (input: unknown): ServerOsProfile | null => {
  const canonical = normalizeServerOs(input);
  return canonical ? PROFILES[canonical] : null;
};
export const getSupportedServerOsProfiles = (): ServerOsProfile[] => Object.values(PROFILES).map((p) => ({ ...p }));
export { COMMAND_ENVIRONMENT };
