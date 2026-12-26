import { promises as fs } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const DIAGNOSTIC_BIND = 'SLIDE_HTTP_BIND:-127.0.0.1';
const TLS_HTTPS = 'SLIDE_HTTPS_PORT:-443';
const TLS_REDIRECT = 'SLIDE_HTTP_REDIRECT_PORT:-80';
const list = (value: unknown): string[] => Array.isArray(value) ? value.map(String) : [];

// GitHub #466 / OCR-0479: Boolean([]) is true and [].every(...) is vacuously true.
export function diagnosticListenerFailures(ports: unknown): string[] {
  const entries = list(ports);
  if (entries.length === 0) return ['frontend must retain a loopback-only diagnostic listener'];
  if (!entries.every(entry => entry.includes(DIAGNOSTIC_BIND))) return ['frontend port 8080 must default to loopback'];
  return [];
}

export function retainedPortConstraintFailures(apiPorts: unknown, frontendPorts: unknown, tlsPorts: unknown): string[] {
  const failures: string[] = [];
  if (apiPorts) failures.push('api and raw Agent WebSocket ports must remain internal');
  failures.push(...diagnosticListenerFailures(frontendPorts));
  const tlsEntries = list(tlsPorts);
  if (!tlsPorts) failures.push('TLS edge must publish HTTPS and the HTTP redirect');
  if (!tlsEntries.some(entry => entry.includes(TLS_HTTPS))) failures.push('TLS edge must publish HTTPS');
  if (!tlsEntries.some(entry => entry.includes(TLS_REDIRECT))) failures.push('TLS edge must publish the HTTP redirect');
  return failures;
}

if (Boolean(process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)) {
  await runDeploymentSecurityGate();
}

async function runDeploymentSecurityGate(): Promise<void> {
  const root = path.resolve(import.meta.dirname, '..', '..');
  const YAML = createRequire(path.join(root, 'apps/db-ops-api/package.json'))('yaml') as { parse(input: string): Record<string, any> };
  const read = (rel: string) => fs.readFile(path.join(root, rel), 'utf8');
  const compose = YAML.parse(await read('compose.production.yaml')) as Record<string, any>;
  const services = compose.services ?? {}, failures: string[] = [];
  const check = (cond: unknown, msg: string) => { if (!cond) failures.push(msg); };
  const envOf = (svc: Record<string, any>): Record<string, string> => Array.isArray(svc.environment)
    ? Object.fromEntries(svc.environment.map((e: string) => { const i = e.indexOf('='); return i < 0 ? [e, ''] : [e.slice(0, i), e.slice(i + 1)]; }))
    : (svc.environment ?? {});
  const volSources = (svc: Record<string, any>) => list(svc.volumes).map(v => v.split(':', 1)[0]);
  const checkHardened = (name: string, svc: Record<string, any>, capMsg = `${name} must drop all capabilities`) => {
    check(list(svc.cap_drop).includes('ALL'), capMsg);
    check(list(svc.security_opt).includes('no-new-privileges:true'), `${name} must set no-new-privileges`);
    check(svc.privileged !== true, `${name} must not be privileged`);
  };

  for (const req of ['tls-edge', 'frontend', 'api', 'prompt-storage-init', 'sandbox-controller', 'mysql']) check(Boolean(services[req]), `missing service ${req}`);
  const api = services.api ?? {}, promptInit = services['prompt-storage-init'] ?? {}, controller = services['sandbox-controller'] ?? {};
  const frontend = services.frontend ?? {}, tlsEdge = services['tls-edge'] ?? {}, declaredVolumes = new Set(Object.keys(compose.volumes ?? {}));
  const socketOwners = Object.entries(services).filter(([, s]) => JSON.stringify((s as any).volumes ?? []).includes('docker.sock')).map(([n]) => n);

  check(socketOwners.length === 1 && socketOwners[0] === 'sandbox-controller', 'only sandbox-controller may mount docker.sock');
  check(!JSON.stringify(api).includes('docker.sock'), 'api must not reference docker.sock');
  check(api.read_only === true, 'api root filesystem must be read-only');
  check(controller.read_only === true, 'sandbox-controller root filesystem must be read-only');
  for (const [n, s] of [['api', api], ['sandbox-controller', controller], ['frontend', frontend], ['tls-edge', tlsEdge]] as const) checkHardened(n, s);
  check(!controller.ports, 'sandbox-controller must not publish a host port');

  const apiEnv = envOf(api), ctrlEnv = envOf(controller);
  const frontendProxyIp = frontend.networks?.edge?.ipv4_address, tlsEdgeIp = tlsEdge.networks?.edge?.ipv4_address;
  check(Boolean(frontendProxyIp && tlsEdgeIp && frontendProxyIp !== tlsEdgeIp) && apiEnv.API_TRUSTED_PROXY_IPS === `${frontendProxyIp},${tlsEdgeIp}`,
    'API must trust the fixed frontend and TLS edge addresses in that order');
  check(Boolean(compose.networks?.edge?.ipam?.config?.[0]?.ip_range), 'edge must keep dynamic allocation separate from the static proxy addresses');
  failures.push(...retainedPortConstraintFailures(api.ports, frontend.ports, tlsEdge.ports));
  check(list(tlsEdge.volumes).some(e => e.includes('SLIDE_TLS_CERT') && e.endsWith(':ro')), 'TLS certificate must be an operator-managed read-only mount');
  check(list(tlsEdge.volumes).some(e => e.includes('SLIDE_TLS_KEY') && e.endsWith(':ro')), 'TLS private key must be an operator-managed read-only mount');
  check(String(api.user) === '10001:10001', 'api must run as the dedicated non-root UID');

  check(String(promptInit.user) === '0:0', 'prompt storage initializer must explicitly run as root');
  check(promptInit.read_only === true, 'prompt storage initializer root filesystem must be read-only');
  checkHardened('prompt storage initializer', promptInit, 'prompt storage initializer must drop all capabilities first');
  check(['CHOWN', 'DAC_OVERRIDE', 'FOWNER'].every(c => list(promptInit.cap_add).includes(c)) && list(promptInit.cap_add).length === 3,
    'prompt storage initializer must receive only the capabilities needed to repair volume ownership');
  check(promptInit.network_mode === 'none', 'prompt storage initializer must not have network access');
  check(!promptInit.ports && !promptInit.expose, 'prompt storage initializer must not expose ports');
  check(api.depends_on?.['prompt-storage-init']?.condition === 'service_completed_successfully', 'api must wait for prompt storage initialization');
  check(String(controller.user).includes('ROOTLESS_DOCKER_UID'), 'controller UID must match the rootless Docker owner');

  for (const source of volSources(api)) check(declaredVolumes.has(source), `api volume ${source} must be a named volume, not a host bind`);
  check(volSources(api).every(s => s !== '.' && s !== root), 'api must not mount the repository');
  check(apiEnv.AGENT_WORKSPACE === '/var/lib/slide-agent', 'api must use the dedicated Agent state volume');
  check(apiEnv.PROMPT_VERSIONS_DIR === '/var/lib/slide-agent/prompts', 'api must persist prompts in the Agent state volume');
  check(apiEnv.SLIDE_SOURCE_ROOT === '/var/lib/slide-agent/source-snapshots', 'source sync must use the writable Agent state volume');
  check(String(apiEnv.SLIDE_GITLAB_ORIGINS).includes('SLIDE_GITLAB_ORIGINS'), 'api must receive operator-approved GitLab origins');
  check(String(apiEnv.SLIDE_SOURCE_SIGNING_KEY).includes('SLIDE_SOURCE_SIGNING_KEY'), 'api must receive the optional source signing key');
  check(/apt-get install[^\n]*\bgit\b/.test((await read('apps/db-ops-api/Dockerfile')).split('AS production')[1] ?? ''), 'production source connector requires Git in the API image');
  check(list(promptInit.volumes).includes('agent-state:/var/lib/slide-agent'), 'prompt storage initializer and api must share the Agent state volume');
  const promptCmd = JSON.stringify(promptInit.command ?? '');
  check(promptCmd.includes('/var/lib/slide-agent/prompts') && promptCmd.includes('10001:10001'), 'prompt storage initializer must repair the configured prompt directory for the api UID');
  check(apiEnv.SANDBOX_CONTROLLER_URL === 'http://sandbox-controller:3010', 'api must call the internal sandbox controller');
  check(!('DOCKER_HOST' in apiEnv), 'api must not receive DOCKER_HOST');
  check(!('SLIDE_ALLOW_MONITORING_UNCONFIGURED' in apiEnv), 'production compose must not inject removed SLIDE_ALLOW_MONITORING_UNCONFIGURED env var');
  check(!('METRICS_COLLECTION_ENABLED' in apiEnv) && !('SLIDE_HERTZBEAT_MONITORING_CUTOVER' in apiEnv), 'production compose must not inject removed legacy monitoring flags');
  const removedHbVars = [
    'SLIDE_HERTZBEAT_READ_ORIGIN', 'SLIDE_HERTZBEAT_READ_TOKEN', 'SLIDE_HERTZBEAT_READ_TOKEN_FILE', 'SLIDE_HERTZBEAT_VIEWER_ORIGIN',
    'SLIDE_HERTZBEAT_BINDINGS', 'SLIDE_HERTZBEAT_MANAGED_POSTGRES', 'SLIDE_HERTZBEAT_MANAGED_MYSQL84', 'SLIDE_HERTZBEAT_SOURCE_ID',
    'SLIDE_HERTZBEAT_ADMIN_UI_ORIGIN', 'SLIDE_HERTZBEAT_WRITE_TOKEN', 'SLIDE_HERTZBEAT_WRITE_TOKEN_FILE',
  ];
  check(removedHbVars.every(k => !(k in apiEnv)), 'production compose must not inject removed legacy HertzBeat reader/viewer/managed env vars (configured in system_config)');

  const receiptOverlay = YAML.parse(await read('deploy/hertzbeat/receipts.overlay.yaml')) as Record<string, any>;
  const receiver = receiptOverlay.services?.['hertzbeat-feishu-receipt'] ?? {};
  check(Boolean(receiptOverlay.services?.['hertzbeat-feishu-receipt']), 'HertzBeat receipt overlay must define hertzbeat-feishu-receipt');
  check(receiver.build?.dockerfile === 'deploy/hertzbeat/Dockerfile.receipt-feishu', 'hertzbeat-feishu-receipt must build from its dedicated lightweight Dockerfile');
  check(!JSON.stringify(receiver.command ?? '').includes('tsx') && !('TSX_DISABLE_CACHE' in envOf(receiver)), 'hertzbeat-feishu-receipt must run compiled JS without tsx');
  check(String(receiver.user) === '10001:10001', 'hertzbeat-feishu-receipt must run as the dedicated non-root UID');
  check(receiver.read_only === true, 'hertzbeat-feishu-receipt root filesystem must be read-only');
  checkHardened('hertzbeat-feishu-receipt', receiver);
  check(!receiver.ports, 'hertzbeat-feishu-receipt must not publish a host port');
  check(list(receiver.tmpfs).some(e => e.startsWith('/tmp:') && e.includes('noexec') && e.includes('nosuid') && e.includes('nodev')), 'hertzbeat-feishu-receipt must mount /tmp as a restricted tmpfs');
  check(list(receiver.healthcheck?.test).length > 0, 'hertzbeat-feishu-receipt must define a healthcheck');
  const receiptProd = (await read('deploy/hertzbeat/Dockerfile.receipt-feishu')).split('AS production')[1] ?? '';
  check(receiptProd.length > 0, 'receipt receiver Dockerfile must define a production stage');
  check(!/oracle|instantclient|\btsx\b|node_modules/i.test(receiptProd), 'receipt receiver production stage must not include Oracle client, tsx, or node_modules');
  check(/^\s*USER\s+10001:10001\s*$/m.test(receiptProd), 'receipt receiver production stage must switch to non-root UID 10001:10001');

  check(ctrlEnv.DOCKER_HOST === 'unix:///run/docker.sock', 'controller must use the mounted rootless socket');
  check(String(ctrlEnv.SANDBOX_IMAGES).includes(':?'), 'SANDBOX_IMAGES must be required at deployment');
  check(list(controller.volumes).some(v => v.includes('${SANDBOX_WORKSPACE_ROOT:?SANDBOX_WORKSPACE_ROOT is required}:${SANDBOX_WORKSPACE_ROOT:?SANDBOX_WORKSPACE_ROOT is required}:rw')),
    'controller and rootless daemon must see the same sandbox workspace path');
  check(compose.networks?.control?.internal === true && compose.networks?.data?.internal === true, 'control and data networks must be internal');

  for (const [name, svc] of Object.entries(services) as Array<[string, any]>) {
    if (svc.image) check(String(svc.image).includes('@sha256:'), `${name} image must be digest-pinned`);
  }
  for (const df of ['apps/db-ops-api/Dockerfile', 'apps/sandbox-controller/Dockerfile', 'frontend/Dockerfile', 'deploy/hertzbeat/Dockerfile.receipt-feishu']) {
    const fromLines = (await read(df)).split('\n').filter(l => l.trim().startsWith('FROM '));
    check(fromLines.length > 0 && fromLines.every(l => l.includes('@sha256:')), `${df} base images must be digest-pinned`);
  }

  const env = Object.fromEntries((await read('deploy/.env.production.example')).split('\n').filter(l => l && !l.startsWith('#')).map(l => {
    const i = l.indexOf('='); return [l.slice(0, i), l.slice(i + 1)];
  }));
  try {
    const images = JSON.parse(env.SANDBOX_IMAGES ?? '{}') as Record<string, string>;
    check(Object.keys(images).length > 0, 'deployment example must allow at least one sandbox runtime');
    check(Object.values(images).every(img => img.includes('@sha256:')), 'sandbox runtime images must be digest-pinned');
  } catch { failures.push('deployment SANDBOX_IMAGES must be valid JSON'); }

  const frontendNginx = await read('frontend/nginx.conf'), edgeNginx = await read('deploy/nginx-tls.conf');
  for (const [name, cfg] of [['frontend nginx', frontendNginx], ['TLS edge nginx', edgeNginx]] as const) {
    for (const [re, msg] of [
      [/location = \/agent-ws/, 'must define the exact /agent-ws route'], [/proxy_http_version 1\.1/, 'must proxy WebSocket over HTTP/1.1'],
      [/proxy_set_header Upgrade \$http_upgrade/, 'must forward Upgrade'], [/proxy_set_header Connection/, 'must forward Connection upgrade'],
      [/proxy_set_header Host \$host/, 'must preserve Host'], [/proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for/, 'must append X-Forwarded-For'],
      [/proxy_set_header X-Forwarded-Proto (\$slide_forwarded_proto|https)/, 'must forward the external scheme'], [/proxy_read_timeout 3600s/, 'must allow long-lived WebSockets'],
    ] as const) check(re.test(cfg), `${name} ${msg}`);
  }
  check(/return 308 https:\/\/\$host\$request_uri/.test(edgeNginx), 'TLS edge HTTP listener must only redirect to HTTPS');
  check(/ssl_certificate \/etc\/nginx\/tls\/tls\.crt/.test(edgeNginx), 'TLS edge must load the mounted certificate');
  check(/map \$http_x_forwarded_proto \$slide_forwarded_proto/.test(frontendNginx), 'frontend nginx must preserve the trusted outer proxy scheme');

  const qualScript = await read('scripts/qualification/run-sandbox-security.sh');
  const linuxIdx = qualScript.indexOf('uname -s'), composeIdx = qualScript.indexOf('docker compose');
  check(linuxIdx >= 0, 'sandbox qualification must reject non-Linux hosts');
  check(composeIdx >= 0 && linuxIdx < composeIdx, 'sandbox qualification must check Linux before resolving Compose secrets');
  check(qualScript.includes('SLIDE_ENV_FILE'), 'sandbox qualification must accept an operator-managed Compose env file');

  if (failures.length) throw new Error(`deployment security invariants failed:\n- ${failures.join('\n- ')}`);
  console.log('deployment security invariants passed');
}
