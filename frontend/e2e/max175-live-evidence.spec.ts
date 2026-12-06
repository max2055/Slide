import { expect, test } from '@playwright/test';
import Fastify from '../../apps/db-ops-api/node_modules/fastify/fastify.js';
import { createServer } from 'vite';
import { Client } from 'ssh2';
import { randomBytes } from 'node:crypto';
import { spawn, spawnSync, execFile, execFileSync, type ChildProcess } from 'node:child_process';
import { createRequire } from 'node:module';
import { createServer as createNetServer } from 'node:net';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { mkdir, open, writeFile } from 'node:fs/promises';
import { encryptData, decryptData } from '../../apps/db-ops-api/src/db-connection.js';
import { ActorContextService } from '../../apps/db-ops-api/src/auth/actor-context.js';
import { createVerifyToken } from '../../apps/db-ops-api/src/auth-middleware.js';
import { requirePermission } from '../../apps/db-ops-api/src/auth/require-permission.js';
import sshSessionPool from '../../apps/db-ops-api/src/ssh-session-pool.js';
import { ServerDiagnosticService } from '../../apps/db-ops-api/src/server-diagnostic-service.js';
import { SnmpClient } from '../../apps/db-ops-api/src/network-devices/snmp-client.js';
import { SnmpDiscovery } from '../../apps/db-ops-api/src/metrics/snmp/collector.js';
import { createConfigurationRegistry } from '../../apps/db-ops-api/src/metrics/config/registry.js';
import type { NormalizedObservation } from '../../apps/db-ops-api/src/contracts/metrics/index.js';
import type { MetricConsumerService } from '../../apps/db-ops-api/src/metrics/consumers/service.js';
import { bindMySql, bindSnmp, type Transport } from '../../apps/db-ops-api/src/metrics/packages/adapters.js';
import { runPackage, type PackageResult } from '../../apps/db-ops-api/src/metrics/packages/runner.js';
import { MysqlMetricStorage } from '../../apps/db-ops-api/src/metrics/storage.js';
import { MysqlPolicyStore } from '../../apps/db-ops-api/src/metrics/policy/store.js';
import { PolicyService } from '../../apps/db-ops-api/src/metrics/policy/service.js';
import { RolloutControl } from '../../apps/db-ops-api/src/metrics/rollout/control.js';

// Opt-in REAL protocol qualification, not a simulated SNMP agent or response fixture.
// The ONLY HTTP overlay is diagnostic POST: real service + real SSH, with a
// loopback connection seam (production target authorization is deliberately unchanged).
test.skip(process.env.MAX175_LIVE_TARGET !== '1', 'Explicit isolated Docker qualification opt-in required');
const require = createRequire(new URL('../../apps/db-ops-api/package.json', import.meta.url));
const mysql = require('mysql2/promise'), bcrypt = require('bcrypt');
const runId = `max175-live-${randomBytes(8).toString('hex')}`;
const output = resolve(process.env.MAX175_OUTPUT_DIR ?? 'test-results-max175-live', runId);
const mysqlImage = 'mysql:8.4';
const loopback = '127.0.0.1';
const schema = `db_ops_ai_qualification_${runId.replaceAll('-', '_')}`;
const asyncExec = promisify(execFile);
const sshClients = new Set<Client>();
const browserObservations = new Map<string, NormalizedObservation>();
const sshCalls: unknown[] = [], snmpCalls: unknown[] = [], collections: unknown[] = [], queries: unknown[] = [];
const registry = createConfigurationRegistry();
let pool: any, api: ChildProcess | undefined, vite: Awaited<ReturnType<typeof createServer>>, overlay: ReturnType<typeof Fastify>;
let mysqlId: string | undefined, targetId: string | undefined, dockerNetworkId: string | undefined;
let sshPort: number, token: string, permissions: string[], url: string;
let serverId: number, instanceId: number, networkId: number, diagnostics: any, metadata: any;
const secret = randomBytes(32).toString('hex'), encryption = randomBytes(32).toString('hex');
const password = randomBytes(24).toString('hex'), community = randomBytes(24).toString('hex');
const mysqlPassword = randomBytes(32).toString('hex');
const pins = Object.fromEntries(['mysql-representative', 'linux-host', 'snmp-standard'].map(id => {
  const p = registry.list().find(r => r.package.id === id && r.package.version === '1.0.0')!.package;
  return [id, { id: p.id, version: p.version, digest: p.digest }];
}));
function docker(args: string[], input?: string, env?: NodeJS.ProcessEnv) {
  return execFileSync('docker', args, { input, env, encoding: 'utf8', timeout: 30_000 });
}
function publishedPort(id: string, containerPort: string) {
  const mapping = docker(['port', id, containerPort]).trim();
  const port = /^127\.0\.0\.1:(\d+)$/.exec(mapping)?.[1];
  if (!port) throw new Error(`Missing loopback Docker port for ${containerPort}`);
  return Number(port);
}
async function freePort() {
  const listener = createNetServer();
  await new Promise<void>((ok, fail) => listener.once('error', fail).listen(0, loopback, ok));
  const port = (listener.address() as { port: number }).port;
  await new Promise<void>((ok, fail) => listener.close(error => error ? fail(error) : ok()));
  return port;
}
async function connect() {
  const client = new Client(); sshClients.add(client);
  await new Promise<void>((ok, fail) => client.once('ready', ok).once('error', fail).connect({
    host: loopback, port: sshPort, username: 'fixture', password, readyTimeout: 5000,
  }));
  return client;
}
async function execute(client: Client, commands: string[], options: any) {
  const results = await sshSessionPool.execCommands(client, commands, options);
  sshCalls.push({ commands, results }); return results;
}
async function ready(address: string, process?: ChildProcess) {
  await expect.poll(async () => {
    if (process && (process.exitCode !== null || process.signalCode !== null)) throw new Error('Task API exited; inspect api.private.log');
    try { return (await fetch(address, { signal: AbortSignal.timeout(2000) })).status; } catch { return 0; }
  }, { timeout: 60_000 }).toBe(200);
}
test.beforeAll(async () => {
  // A cold run may build the RPM-based Linux fixture and pull the MySQL image.
  test.setTimeout(480_000);
  await mkdir(output, { recursive: true, mode: 0o700 });
  console.log(`MAX-175 evidence directory ${output}`);
  const { stdout: builtImage } = await asyncExec('docker', ['build', '--quiet', resolve('e2e/fixtures/max175-live-target')], { timeout: 180_000 });
  if (spawnSync('docker', ['image', 'inspect', mysqlImage], { stdio: 'ignore', timeout: 5000 }).status !== 0) {
    await asyncExec('docker', ['pull', mysqlImage], { timeout: 120_000 });
  }
  const labels = ['--label', 'slide.task=MAX-175', '--label', `slide.max175.run=${runId}`];
  dockerNetworkId = docker(['network', 'create', ...labels, runId]).trim();
  mysqlId = docker(['create', '--name', `${runId}-mysql`, ...labels, '--network', dockerNetworkId,
    '--publish', `${loopback}::3306`, '--env', 'MYSQL_ROOT_PASSWORD', '--env', 'MYSQL_ROOT_HOST=%', mysqlImage], undefined,
  { ...process.env, MYSQL_ROOT_PASSWORD: mysqlPassword }).trim();
  docker(['start', mysqlId]);
  const mysqlPort = publishedPort(mysqlId, '3306/tcp');
  targetId = docker(['create', '--name', `${runId}-target`, ...labels, '--network', dockerNetworkId,
    '--memory=512m', '--cpus=1', '--pids-limit=128', '--publish', `${loopback}::22`,
    '--publish', `${loopback}::161/udp`, '--publish', `${loopback}::8080`, builtImage.trim()]).trim();
  docker(['start', targetId]);
  sshPort = publishedPort(targetId, '22/tcp');
  const snmpPort = publishedPort(targetId, '161/udp');
  const targetUrl = `http://${loopback}:${publishedPort(targetId, '8080/tcp')}`;
  await ready(`${targetUrl}/`);
  docker(['exec', '-i', targetId, 'chpasswd'], `fixture:${password}\n`);
  docker(['exec', '-i', targetId, 'sh', '-c', 'umask 077; cat > /run/max175-snmpd.conf'],
    `agentaddress udp:0.0.0.0:161\nview max175 included .1.3.6.1.2.1\nrocommunity ${community} default -V max175\n`);
  docker(['exec', '-d', targetId, '/usr/sbin/snmpd', '-f', '-Lo', '-C', '-c', '/run/max175-snmpd.conf']);
  docker(['exec', targetId, 'sh', '-c', 'printf "MAX175_REAL_JOURNAL_WORKLOAD warning from actual logger\n" | systemd-cat -t max175-isolation -p warning']);
  docker(['exec',targetId,'logger','-u','/run/max175-log.sock','-p','user.warning','-t','max175-isolation','MAX175_REAL_SYSLOG_WORKLOAD from actual logger']);
  docker(['exec',targetId,'sh','-c','for dir in /run/log/journal /var/log/journal; do if [ -d "$dir" ]; then chgrp -R systemd-journal "$dir"; chmod -R g+rX "$dir"; fi; done; chgrp systemd-journal /var/log/messages; chmod 0640 /var/log/messages']);
  const probe=(args:string[])=>{const r=spawnSync('docker',['exec',targetId!,'runuser','-u','fixture','--','journalctl','--no-pager','--quiet','--output=json',...args,'--priority=warning','--lines=200'],{encoding:'utf8',timeout:5000});return {status:r.status,stdout:r.stdout,stderr:r.stderr};};
  metadata = { container: targetId, network:dockerNetworkId, image: docker(['inspect', targetId, '--format', '{{.Image}}']).trim(),
    os: docker(['exec', targetId, 'cat', '/etc/os-release']),
    versions: docker(['exec', targetId, 'rpm', '-q', 'openssh-server', 'net-snmp', 'procps-ng', 'iproute', 'systemd', 'python3','rsyslog']),
    ports: JSON.parse(docker(['inspect', targetId, '--format', '{{json .NetworkSettings.Ports}}'])),
    processes: docker(['exec', targetId, 'ps', '-eo', 'pid,comm,args']),
    journalArgumentProbe:{legacySplit:probe(['--since=-5','minutes']),singleArgument:probe(['--since=-5 minutes'])},
  };
  const [apiPort, wsPort, frontendPort] = await Promise.all([freePort(), freePort(), freePort()]);
  const apiUrl = `http://${loopback}:${apiPort}`;
  const wsUrl = `http://${loopback}:${wsPort}`;
  const env = { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, NODE_ENV: 'development', DOTENV_CONFIG_PATH: '/dev/null',
    DB_HOST: loopback, DB_PORT: String(mysqlPort), DB_USER: 'root', DB_PASSWORD: mysqlPassword, DB_NAME: schema,
    JWT_SECRET_KEY: secret, ENCRYPTION_KEY: encryption, PORT: String(apiPort), AGENT_WS_HOST: loopback, AGENT_WS_PORT: String(wsPort),
    SLIDE_MEMORY_PIPELINE_ENABLED: 'false', METRICS_COLLECTION_ENABLED: 'false', PROMPT_HOT_RELOAD: 'false',
    AGENT_WORKSPACE: output };
  const apiCwd = resolve('../apps/db-ops-api');
  const mysqlOptions = { host: loopback, port: mysqlPort, user: 'root', password: mysqlPassword, connectTimeout: 2000 };
  await expect.poll(async () => { try { const c = await mysql.createConnection(mysqlOptions); await c.end(); return true; } catch { return false; } },
    { timeout: 60_000, message: 'Task-owned MySQL startup' }).toBe(true);
  const migration = await asyncExec(process.execPath, ['--import', 'tsx', 'init-db.ts'], { cwd: apiCwd, env, timeout: 60_000 });
  await writeFile(`${output}/migration.log`, migration.stdout);
  pool = mysql.createPool({ ...mysqlOptions, database: schema, timezone: 'Z' });
  // The registered target and its collector below use this same task-owned server.
  const [versionRows] = await pool.query('SELECT VERSION() AS version');
  const mysqlVersion = versionRows[0]?.version;
  expect(mysqlVersion, 'MAX-175 collector target must report MySQL 8.4').toMatch(/^8\.4\./);
  metadata.mysql_version = mysqlVersion;
  metadata.mysql = { container: mysqlId, image: docker(['inspect', mysqlId, '--format', '{{.Image}}']).trim(), port: mysqlPort, schema };
  await pool.query('UPDATE llm_providers SET enabled=0');
  await pool.query("UPDATE users SET status='inactive' WHERE username <> 'admin'");
  await pool.query("UPDATE users SET password_hash=?,status='active' WHERE username='admin'", [await bcrypt.hash(password,10)]);
  await pool.query("INSERT IGNORE INTO user_roles(user_id,role_id) SELECT u.id,r.id FROM users u JOIN roles r ON r.name='admin' WHERE u.username='admin'");
  const [instance] = await pool.query("INSERT INTO database_instances(name,db_type,host,port,username,password_encrypted,db_version,status,health_status) VALUES ('MAX-175 真实隔离 MySQL','mysql',?,?,'root',?,?,'inactive','unknown')", [loopback, mysqlPort, encryptData(mysqlPassword,encryption), mysqlVersion]);
  instanceId = instance.insertId;
  const [server] = await pool.query("INSERT INTO servers(host,port,label,os_type,credential_type,credential_encrypted,status,collection_enabled) VALUES (?,?,'MAX-175 真实 CentOS Stream 9 容器','centos','password',?,'offline',0)", [loopback, sshPort, encryptData(JSON.stringify({username:'fixture',password}),encryption)]);
  serverId = server.insertId;
  // Existing vendor column has no generic Linux option. Huawei identifies the inventory
  // schema only; the label and evidence explicitly say Linux, and no enterprise OID is used.
  const [network] = await pool.query("INSERT INTO network_devices(name,label,host,vendor,collection_enabled,status) VALUES ('max175-real-linux-snmp','MAX-175 Linux Net-SNMP · 非厂商交换机','127.0.0.1','huawei',0,'unknown')");
  networkId = network.insertId;
  const contexts = new ActorContextService(() => pool), actor = await contexts.loadActiveActor(1);
  const storage = new MysqlMetricStorage(pool), policyStore = new MysqlPolicyStore(() => pool);
  const policy = new PolicyService(policyStore,registry,{exists:async()=>true,inventory:ref=>storage.inventory(ref.type,String(ref.id))});
  const control = new RolloutControl(pool), published = new Set<string>();
  const ssh = await connect();
  const wire = bindSnmp(new SnmpClient(),{version:2,host:loopback,port:snmpPort,community,retries:0}) as Extract<Transport,{method:'snmp'}>;
  const snmp: Extract<Transport,{method:'snmp'}> = {
    method:'snmp',
    get:async(oids,timeout)=>{const rows=await wire.get!(oids,timeout);snmpCalls.push({oids,rows});return rows;},
    table:async(root,timeout)=>{const rows=await wire.table(root,timeout);snmpCalls.push({root,rows});return rows;},
  };
  const discovery = new SnmpDiscovery();
  const jobs = [
    {type:'instance' as const,id:instanceId,pin:pins['mysql-representative'],attributes:{'db.engine':'mysql','db.version':mysqlVersion},transport:bindMySql(pool),evidence:{},collector_ids:['mysql-connections','mysql-limit','mysql-size']},
    {type:'server' as const,id:serverId,pin:pins['linux-host'],attributes:{'os.family':'linux'},transport:{method:'ssh',client:ssh,pool:{execCommands:execute}} as Transport,evidence:{},collector_ids:['linux-host-gauges','linux-filesystem']},
    {type:'network_device' as const,id:networkId,pin:pins['snmp-standard'],attributes:{'snmp.version':2},transport:snmp,evidence:{snmp:discovery}},
  ];
  for(const job of jobs) {
    const at=new Date().toISOString();
    await storage.writeInventory({type:job.type,id:String(job.id),attributes:Object.fromEntries(Object.entries(job.attributes).map(([k,value])=>[k,{value,observed_at:at,source:'real-isolated-target-identity'}]))});
    await policy.changeBinding(actor,{type:job.type,id:job.id},{expected_revision:0,package:job.pin,overrides:{max_rows:{mode:'set',value:16},max_series_per_resource:{mode:'set',value:512}}},true);
  }
  const previous = new Map<string,PackageResult>();
  for(let round=0;round<2;round++) {
    // Net-SNMP's Linux interface cache refresh is about 5s; allow it to observe
    // the completed transfer. This is bounded target sampling, not CI polling.
    if(round) { const response=await fetch(`${targetUrl}/payload`, { signal: AbortSignal.timeout(5000) }); expect((await response.arrayBuffer()).byteLength).toBe(2097152); await new Promise(ok=>setTimeout(ok,6000)); }
    for(const job of jobs) {
      const at=new Date().toISOString(), key=`${job.type}:${job.id}`;
      const result=await runPackage(registry,{package:job.pin,credential_ref:'credential:max175-isolated',overrides:{max_rows:16}},{
        resource:(await storage.inventory(job.type,String(job.id)))!,binding_id:key,attempt_id:`max175-live-${round}-${key}`,config_revision:1,observed_at:at,
        evidence:job.evidence,resolve:async()=>job.transport,states:previous.get(key)?.states,
        ...('collector_ids' in job?{collector_ids:job.collector_ids}:{}),...('metric_keys' in job?{metric_keys:job.metric_keys}:{}),
      });
      collections.push({round,resource:key,result});
      expect(result.attempts.every(a=>a.status==='succeeded'),JSON.stringify(result.attempts)).toBe(true);
      expect(result.observations.length).toBeGreaterThan(0);
      const definitions=registry.catalog(job.pin);
      for(const {observation} of result.observations) {
        const series=JSON.stringify([observation.resource_type,observation.resource_id,observation.metric,observation.dimensions]);
        const ticket={source:'semantic',generation:1,revision:1};
        if(!published.has(series)) { await control.initialize(observation,{source:'semantic',read:'semantic',package:job.pin,revision:1}); await control.applied(observation,ticket); published.add(series); }
        await control.publish(observation,definitions.find(d=>d.id===observation.metric.id)!,ticket);
      }
      await policyStore.reportCapabilities({type:job.type,id:job.id},1,result.capabilities,null);
      previous.set(key,result);
    }
  }
  const networkResult=previous.get(`network_device:${networkId}`)!;
  const rates=networkResult.observations.filter(o=>o.observation.metric.id==='snmp.interface.tx_bits_per_second');
  const rate=rates.find(o=>o.observation.value?.encoding==='float64' && o.observation.value.value>0 && ['good','partial'].includes(o.observation.quality.status))?.observation;
  expect(rate).toBeDefined();
  if (!rate) throw new Error('Expected measured egress rate after the HTTP transfer');
  browserObservations.set('network_device', rate);
  for (const [type, id, metricId] of [['instance', instanceId, 'mysql.connections.limit'], ['server', serverId, 'linux.cpu.user_system_percent']] as const) {
    const observation = previous.get(`${type}:${id}`)?.observations.find(o => o.observation.metric.id === metricId)?.observation;
    if (!observation?.value) throw new Error(`Expected collected value for ${type}:${id} ${metricId}`);
    browserObservations.set(type, observation);
  }
  const first=(collections.find((c:any)=>c.round===0 && c.resource===`network_device:${networkId}`) as any).result.observations;
  const counter=(items:any[])=>items.find(o=>o.observation.metric.id==='snmp.interface.tx_octets_total' && o.observation.dimensions.if_index===rate.dimensions.if_index).observation;
  const before=counter(first),after=counter(networkResult.observations);
  const delta=BigInt(after.value.value)-BigInt(before.value.value);
  expect(delta).toBeGreaterThanOrEqual(2097152n);
  expect(after.counter.discontinuity.epoch).toBe(before.counter.discontinuity.epoch);
  expect((rate.value as any).value).toBeCloseTo(Number(delta)*8000/(Date.parse(after.observed_at)-Date.parse(before.observed_at)),6);
  // Persist interface inventory from the same real IF-MIB table, never invented names/capacity.
  const table=await snmp.table('1.3.6.1.2.1.2.2',5000);
  for(const row of table) {
    const v=(n:number)=>row.values[`1.3.6.1.2.1.2.2.1.${n}`]??row.values[String(n)];
    const value=(n:number)=>{const raw=v(n) as any;return raw && typeof raw==='object' && !Buffer.isBuffer(raw) && 'value' in raw?raw.value:raw;};
    const name=value(2); await pool.query("INSERT INTO network_device_interfaces(device_id,if_index,if_name,speed_bps,admin_status,oper_status,last_seen_at) VALUES (?,?,?,?,?,?,NOW())",[networkId,Number(row.index),Buffer.isBuffer(name)?name.toString():String(name),Number(value(5)),Number(value(7))===1?'up':'down',Number(value(8))===1?'up':'down']);
  }
  const log = await open(`${output}/api.private.log`, 'w', 0o600);
  try {
    api = spawn(process.execPath, ['--import', 'tsx', 'server.ts'], { cwd: apiCwd, env, stdio: ['ignore', log.fd, log.fd] });
    await new Promise<void>((ok, fail) => api!.once('spawn', ok).once('error', fail));
  } finally {
    await log.close();
  }
  await ready(`${apiUrl}/api/health/ready`, api);
  const login=await fetch(`${apiUrl}/api/auth/login`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({username:'admin',password})}); expect(login.ok).toBe(true); token=(await login.json()).token;
  permissions=await (await fetch(`${apiUrl}/api/auth/permissions`,{headers:{Authorization:`Bearer ${token}`}})).json();
  const service=new ServerDiagnosticService({serverDatabaseService:{
    getServerById:async id=>(await pool.query('SELECT * FROM servers WHERE id=?',[id]))[0][0]??null,
    getDecryptedCredentials:async id=>{const row=(await pool.query('SELECT credential_encrypted FROM servers WHERE id=?',[id]))[0][0];return row?JSON.parse(decryptData(row.credential_encrypted,encryption)):null;},
  },sshSessionPool:{getConnection:connect,execCommands:execute,releaseConnection:client=>{client.end();sshClients.delete(client);},closeConnection:client=>{client.destroy();sshClients.delete(client);}}});
  overlay=Fastify(); const verify=createVerifyToken(secret,contexts);
  overlay.post(`/api/servers/${serverId}/collect-diagnostics`,{preHandler:[verify,requirePermission('servers:manage')]},async()=>{
    diagnostics=await service.collectDiagnostics(serverId);return {success:true,diagnostics};
  });
  const overlayUrl=await overlay.listen({host:loopback,port:0});
  // Vite merges object keys without reordering the repository's /api prefix.
  // Put the single qualification route first AFTER resolution, before proxy setup.
  vite=await createServer({root:resolve('.'),configFile:resolve('vite.config.js'),cacheDir:resolve(output,'vite-cache'),plugins:[{
    name:'max175-real-ssh-qualification-route',configResolved(config){
      config.server.proxy={
        [`^/api/servers/${serverId}/collect-diagnostics$`]:{target:overlayUrl},
        ...config.server.proxy,
      };
    },
  }],server:{host:loopback,port:frontendPort,strictPort:true,proxy:{
    '/api':{target:apiUrl},'/__slide':{target:wsUrl},'/agent-ws':{target:wsUrl,ws:true},
  }}});
  await vite.listen();
  url = `http://${loopback}:${(vite.httpServer!.address() as { port: number }).port}`;
  metadata.services = { apiPid: api.pid, apiPort, wsPort, frontendPort: new URL(url).port, overlayPort: new URL(overlayUrl).port };
});
async function stopApi(child: ChildProcess | undefined) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>(ok => {
    const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
    child.once('exit', () => { clearTimeout(timer); ok(); });
    child.kill('SIGTERM');
  });
}
test.afterAll(async()=>{
  test.setTimeout(90_000);
  const errors: string[] = [];
  const cleanup: Record<string, unknown> = { runId, errors };
  const clean = async (step: string, action: () => unknown) => {
    try { await action(); } catch { errors.push(step); }
  };
  await clean('close Vite', () => vite?.close());
  await clean('close diagnostic overlay', () => overlay?.close());
  await clean('close SSH clients', () => {
    for (const client of sshClients) client.destroy();
    sshSessionPool.closeAll();
  });
  await clean('stop API', async () => { await stopApi(api); cleanup.apiStopped = api?.pid; });
  if (pool) {
    await clean('drop schema', async () => {
      await pool.query(`DROP DATABASE IF EXISTS ${schema}`);
      const [remaining] = await pool.query('SELECT SCHEMA_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME=?', [schema]);
      expect(remaining).toEqual([]);
      cleanup.schemaDropped = schema;
    });
    await clean('close database pool', () => pool.end());
  }
  for (const [key, id] of [['targetRemoved', targetId], ['mysqlRemoved', mysqlId]] as const) {
    if (!id) continue;
    await clean(key, () => {
      expect(docker(['inspect', id, '--format', '{{index .Config.Labels "slide.max175.run"}}']).trim()).toBe(runId);
      docker(['stop', id]);
      docker(['rm', '--volumes', id]);
      cleanup[key] = id;
    });
  }
  if (dockerNetworkId) await clean('remove network', () => {
    expect(docker(['network', 'inspect', dockerNetworkId!, '--format', '{{index .Labels "slide.max175.run"}}']).trim()).toBe(runId);
    docker(['network', 'rm', dockerNetworkId!]);
    cleanup.networkRemoved = dockerNetworkId;
  });
  await writeFile(`${output}/cleanup.json`,JSON.stringify(cleanup,null,2));
  const sourceHead = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const sourceDirty = Boolean(execFileSync('git', ['status', '--porcelain', '--untracked-files=no'], { encoding: 'utf8' }).trim());
  const evidence=JSON.stringify({sourceHead,sourceDirty,metadata,
    limitations:['Real protocol isolation, NOT shared online SSH/SNMP qualification','Only diagnostic POST uses real-SSH loopback connection seam; other HTTP uses full formal Fastify','Linux Net-SNMP target is NOT Huawei hardware; inventory enum does not establish vendor support','Container has no systemd PID1; services remain unknown; overall diagnostic is partial','Direct package invocation/publication does not qualify the production scheduler or online binding activation'],
    collections,queries,diagnostics,sshCalls,snmpCalls,productModelCalls:0},null,2);
  for(const credential of [password,community,secret,encryption,mysqlPassword,token].filter(Boolean)) expect(evidence.includes(credential)).toBe(false);
  await writeFile(`${output}/live-evidence.json`,evidence);
  expect(errors, 'MAX-175 fixture cleanup').toEqual([]);
});

test('real isolated collection → formal storage/query → normal metrics, logs and interfaces',async({page})=>{
  test.setTimeout(120_000); const requests:string[]=[],errors:string[]=[];
  page.on('request',r=>{if(r.url().includes('diagnostics'))requests.push(`${r.method()} ${new URL(r.url()).pathname}`);});
  page.on('pageerror',e=>errors.push(e.message));
  await page.addInitScript(({token,permissions})=>{localStorage.setItem('token',token);localStorage.setItem('slide.control.session_token.v1',token);localStorage.setItem('permissions',JSON.stringify(permissions));localStorage.setItem('slide.i18n.locale','zh-CN');},{token,permissions});
  for(const width of [1440,768,390]) for(const theme of ['light','dark']) {
    await page.setViewportSize({width,height:1000});
    for(const [type,id,path,tag] of [['instance',instanceId,`/instance-detail?id=${instanceId}`,'instance-detail-page'],['server',serverId,`/server-detail?id=${serverId}`,'server-detail'],['network_device',networkId,`/network-device-detail?networkDeviceId=${networkId}`,'network-device-detail']] as const) {
      const latest = page.waitForResponse(response => {
        if (!response.url().endsWith('/api/metrics/latest') || response.request().method() !== 'POST') return false;
        const resource = response.request().postDataJSON();
        return resource?.type === type && resource?.id === id;
      });
      await page.goto(url+path); await page.evaluate(theme=>document.documentElement.dataset.themeMode=theme,theme);
      const view=page.locator(tag); await view.getByRole('tab',{name:'指标与趋势',exact:true}).click();
      const response = await latest;
      expect(response.status()).toBe(200);
      const body: Awaited<ReturnType<MetricConsumerService['latest']>> = await response.json();
      const observation = browserObservations.get(type)!;
      const metricId = observation.metric.id;
      const metric = body.metrics.find(metric => metric.definition.id === metricId);
      expect(metric?.series).toContainEqual(expect.objectContaining({
        observation_id: observation.id, dimensions: observation.dimensions, value: observation.value, observed_at: observation.observed_at,
      }));
      queries.push({ width, theme, status: response.status(), resource: body.resource, metric: metricId, observationId: observation.id });
      const metrics = view.locator('resource-metric-browser');
      await metrics.getByRole('searchbox', { name: '搜索指标' }).fill(metricId);
      const timedRows = metrics.getByRole('row').filter({ has: page.locator(`time[datetime="${observation.observed_at}"]`) });
      const row = type === 'network_device'
        ? timedRows.filter({ hasText: `if_index=${observation.dimensions.if_index}` })
        : timedRows;
      await expect(row).toHaveCount(1);
      let reading = `${observation.value!.value} ${observation.unit}`;
      if (type === 'instance') reading = `${observation.value!.value} 个连接`;
      if (type === 'network_device') reading = `${new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 }).format(Number(observation.value!.value))} bit/s`;
      await expect(row.locator('.number')).toHaveText(reading);
      expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
      await page.screenshot({path:`${output}/${type}-live-metrics-${width}-${theme}.png`,fullPage:true});
      if(type==='network_device') {await view.getByRole('tab',{name:'接口',exact:true}).click();await expect(view.locator('app-data-table')).toContainText('eth0');await page.screenshot({path:`${output}/network-live-interfaces-${width}-${theme}.png`,fullPage:true});}
      if(type==='server') {
        await view.getByRole('tab',{name:'诊断',exact:true}).click();
        await view.getByRole('group', { name: '诊断维度切换' }).getByRole('button', { name: '日志', exact: true }).click();
        await view.getByRole('button',{name:'刷新',exact:true}).click();
        expect(requests.filter(r=>r.startsWith('GET '))).toEqual([]);
        await expect(view.locator('server-diagnostic-panel')).toContainText('未取得近期系统日志，样本数量未知');
        const response=page.waitForResponse(r=>r.url().endsWith('/collect-diagnostics'));
        await view.getByRole('button',{name:'采集诊断证据',exact:true}).click(); expect((await response).status()).toBe(200);
        await expect(view.locator('server-diagnostic-panel')).toContainText('MAX175_REAL_JOURNAL_WORKLOAD');
        expect(diagnostics.quality).toBe('partial'); expect(diagnostics.recentSystemLogs.quality).toBe('good');
        expect(diagnostics.recentSystemLogs.reason).toBeUndefined();
        expect(diagnostics.recentSystemLogs.items.some((item: any) => item.message.includes('MAX175_REAL_JOURNAL_WORKLOAD') && item.timestamp)).toBe(true);
        expect(sshCalls.some((call: any) => call.commands.some((command: string) => command.includes('tail -n 200')))).toBe(false);
        expect(diagnostics.serviceStatus.quality).toBe('unknown');
        await page.screenshot({path:`${output}/server-live-logs-${width}-${theme}.png`,fullPage:true});
      }
    }
  }
  expect(requests.filter(r=>r.startsWith('GET '))).toEqual([]); expect(requests.filter(r=>r.startsWith('POST '))).toHaveLength(6);expect(errors).toEqual([]);
  await writeFile(`${output}/browser.json`,JSON.stringify({viewports:[1440,768,390],themes:['light','dark'],requests,errors,source:'real collected values; formal application shell and API; diagnostic POST transport qualification seam'},null,2));
});
