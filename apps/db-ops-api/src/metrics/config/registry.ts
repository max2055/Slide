import { dynamicSpecs, dynamicReleases } from '../packages/dynamic-discovery.js';
import { compileReviewedSql } from '../database/reviewed-sql.js';
import { PackageRegistry } from '../packages/model.js';
import { builtinReleases, canonicalDefinitions, implementationSpecs } from '../packages/builtins.js';
import { databaseReleases, databaseSpecs, capacityReleases, capacitySpecs, postgres1616Specs, postgres1616Release, oracle1919Specs, oracle1919Release, vendorLifecycleSpecs, vendorLifecycleReleases, oracle112Specs, oracle112Release } from '../database/catalog.js';
import { createSnmpPackage } from '../snmp/package.js';
import { diagnosticSpecs, diagnosticReleases, oracle112DiagnosticSpecs, oracle112DiagnosticRelease, postgres1616DiagnosticSpecs, postgres1616DiagnosticRelease, dameng81DiagnosticSpecs, dameng81DiagnosticRelease } from '../database/diagnostics.js';
import { hostDiagnosticSpecs, hostDiagnosticRelease } from '../packages/host-diagnostics.js';

export function createConfigurationRegistry(reviewed?: unknown[]): PackageRegistry {
  const custom = compileReviewedSql(reviewed);
  const snmp = createSnmpPackage();
  const registry = new PackageRegistry(canonicalDefinitions, [...implementationSpecs, ...databaseSpecs, ...capacitySpecs, ...postgres1616Specs, ...oracle1919Specs, ...vendorLifecycleSpecs, ...oracle112Specs, ...diagnosticSpecs, ...oracle112DiagnosticSpecs, ...postgres1616DiagnosticSpecs, ...dameng81DiagnosticSpecs, ...hostDiagnosticSpecs, ...snmp.specs, ...dynamicSpecs, ...custom.specs]);
  [...builtinReleases(), ...databaseReleases(), ...capacityReleases(), postgres1616Release(), oracle1919Release(), ...vendorLifecycleReleases(), oracle112Release(), ...diagnosticReleases(), oracle112DiagnosticRelease(), postgres1616DiagnosticRelease(), dameng81DiagnosticRelease(), hostDiagnosticRelease(), snmp.legacyRelease, snmp.release, ...dynamicReleases(), ...custom.releases].forEach(release => registry.install(release));
  return registry;
}
