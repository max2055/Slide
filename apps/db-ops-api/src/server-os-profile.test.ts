import { describe, expect, it } from 'vitest';
import { getServerOsProfile, isSupportedServerOs, normalizeServerOs, type SupportedServerOs } from './server-os-profile.js';

describe('server OS normalization', () => {
  it.each([
    ['kylin', 'kylin'], ['Kylin V10', 'kylin'], ['rhel 8', 'rhel'], ['RHEL8', 'rhel'],
    ['red hat enterprise linux 9', 'rhel'], ['centos 7', 'centos'], ['CentOS Linux 8', 'centos'], ['centos9', 'centos'],
    ['CentOS Stream 9', 'centos'], ['Ubuntu 22.04', 'ubuntu'], ['Ubuntu 24.04 LTS', 'ubuntu'],
    ['Debian 12', 'debian'], ['Debian GNU/Linux 12', 'debian'], ['Rocky Linux 9', 'rocky'],
    ['AlmaLinux 9.3', 'almalinux'], ['openEuler 22.03', 'openeuler'], ['Anolis OS 8', 'anolis'],
  ] as const)('normalizes %s to %s', (input, expected: SupportedServerOs) => {
    expect(normalizeServerOs(input)).toBe(expected);
    expect(isSupportedServerOs(input)).toBe(true);
    expect(getServerOsProfile(input)?.canonical).toBe(expected);
  });

  it.each(['', '   ', null, undefined, 'Windows Server 2022', 'Linux', 'AIX', 'FreeBSD 14', 'rhel; id', 'centos $(id)', 'kylin\ncat /etc/passwd', '../ubuntu'])(
    'rejects unsupported or unsafe OS label %s', input => {
      expect(normalizeServerOs(input)).toBeNull(); expect(isSupportedServerOs(input)).toBe(false); expect(getServerOsProfile(input)).toBeNull();
    },
  );

  it('exposes a locale-independent command environment for every supported profile', () => {
    for (const value of ['kylin', 'rhel', 'centos', 'ubuntu', 'debian', 'rocky', 'almalinux', 'openeuler', 'anolis'] as const) {
      expect(getServerOsProfile(value)).toMatchObject({ canonical: value, commandEnvironment: 'LC_ALL=C LANG=C' });
    }
  });
});
