import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const frontendRoot = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(frontendRoot, '..');
const playwrightCli = path.join(frontendRoot, 'node_modules/@playwright/test/cli.js');
const partsPort = 5188;

const walk = async (dir, acc = []) => {
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) await walk(full, acc); else acc.push(full);
  }
  return acc;
};
const findTrace = async (dir) => (await walk(dir).catch(() => [])).find((f) => f.endsWith(`${path.sep}trace.zip`)) || '';
const listOrNull = async (dir) => { try { return (await readdir(dir)).sort().join('\n'); } catch (e) { if (e.code === 'ENOENT') return null; throw e; } };
const sha256 = async (file) => createHash('sha256').update(await readFile(file)).digest('hex');

const runConfig = (root, config) => new Promise((resolve) => {
  const env = { ...process.env }; delete env.PLAYWRIGHT_MANAGED_ENV;
  const child = spawn(process.execPath, [playwrightCli, 'test', '--config', config, '--reporter=line', '--workers=1'], { cwd: root, env });
  let output = '';
  child.stdout.on('data', (c) => { output += c; });
  child.stderr.on('data', (c) => { output += c; });
  const timer = setTimeout(() => child.kill('SIGTERM'), 120_000);
  child.on('close', (code) => { clearTimeout(timer); resolve({ config, code, output }); });
});

const assertPortFree = (port) => new Promise((resolve, reject) => {
  const s = createServer();
  s.once('error', () => reject(new Error(`port ${port} is already in use`)));
  s.listen(port, '127.0.0.1', () => s.close(() => resolve()));
});

function dockerExcludes(rules, file) {
  const candidates = [file, ...file.split('/').slice(0, -1).map((_, i, a) => a.slice(0, i + 1).join('/'))];
  let excluded = false;
  for (const raw of rules.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const negate = line.startsWith('!'), body = (negate ? line.slice(1) : line).replace(/^\//, '');
    let src = '';
    for (let i = 0; i < body.length; i += 1) {
      if (body.startsWith('**/', i)) { src += '(?:.*/)?'; i += 2; }
      else if (body.startsWith('**', i)) { src += '.*'; i += 1; }
      else if (body[i] === '*') src += '[^/]*';
      else src += body[i].replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
    const re = new RegExp(`^${src}$`);
    if (candidates.some((c) => re.test(c))) excluded = !negate;
  }
  return excluded;
}

test('parts output directory keeps failure traces out of the main Playwright run', async () => {
  const parts = (await import('./playwright.parts.config.ts')).default;
  const main = (await import('./playwright.config.ts')).default;
  assert.equal(main.outputDir, undefined);
  assert.equal(main.use.trace, 'retain-on-failure');
  assert.equal(typeof parts.outputDir, 'string');
  assert.equal(parts.use.trace, 'retain-on-failure');
  assert.equal(path.isAbsolute(parts.outputDir), false);
  const partsRelative = parts.outputDir.replace(/^\.\//, '');
  assert.notEqual(partsRelative, 'test-results');
  assert.equal(partsRelative.includes('..'), false);
  const sameRootMain = path.resolve(frontendRoot, 'test-results'), sameRootParts = path.resolve(frontendRoot, parts.outputDir);
  assert.notEqual(sameRootMain, sameRootParts);
  assert.equal(sameRootParts.startsWith(sameRootMain + path.sep), false);
  assert.equal(sameRootMain.startsWith(sameRootParts + path.sep), false);

  const userMain = await listOrNull(path.join(frontendRoot, 'test-results'));
  const userParts = await listOrNull(path.join(frontendRoot, partsRelative));
  const evidenceDir = process.env.MAX298_EVIDENCE_DIR || '';
  const root = path.join(tmpdir(), `max298-output-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  await mkdir(root, { recursive: true });
  const runs = [];
  try {
    await writeFile(path.join(root, 'package.json'), '{"name":"max298-output-isolation","private":true}\n');
    await symlink(path.join(frontendRoot, 'node_modules'), path.join(root, 'node_modules'), 'dir');
    for (const cfg of ['playwright.config.ts', 'playwright.parts.config.ts']) await writeFile(path.join(root, cfg), await readFile(path.join(frontendRoot, cfg)));
    await mkdir(path.join(root, 'e2e'), { recursive: true });
    await writeFile(path.join(root, 'index.html'), '<!doctype html><title>max298</title>\n');
    await writeFile(path.join(root, 'e2e/message-parts.spec.ts'), "import { expect, test } from '@playwright/test';\ntest('controlled failure retains a trace', async ({ page }) => { await page.goto('about:blank'); expect(1).toBe(2); });\n");

    const mainDir = path.join(root, 'test-results'), partsDir = path.join(root, partsRelative);
    await assertPortFree(partsPort);

    const firstMain = await runConfig(root, 'playwright.config.ts'); runs.push(firstMain);
    assert.equal(firstMain.code, 1, firstMain.output);
    const mainTrace = await findTrace(mainDir); assert.ok(mainTrace, 'main config did not retain a failure trace');
    const mainSentinel = path.join(mainDir, 'isolation-sentinel.txt');
    await writeFile(mainSentinel, 'main-trace-must-survive-parts\n');
    const mainTraceHash = await sha256(mainTrace);

    const partsRun = await runConfig(root, 'playwright.parts.config.ts'); runs.push(partsRun);
    assert.equal(partsRun.code, 1, partsRun.output);
    const partsTrace = await findTrace(partsDir); assert.ok(partsTrace, `parts config did not retain a failure trace\n${partsRun.output}`);
    assert.equal(await readFile(mainSentinel, 'utf8'), 'main-trace-must-survive-parts\n');
    assert.equal(await sha256(mainTrace), mainTraceHash);
    const mainFilesAfterParts = (await walk(mainDir)).map((f) => path.relative(root, f));
    const mainTraceBytes = await readFile(mainTrace);
    const partsSentinel = path.join(partsDir, 'isolation-sentinel.txt');
    await writeFile(partsSentinel, 'parts-trace-must-survive-main\n');
    const partsTraceHash = await sha256(partsTrace);

    const secondMain = await runConfig(root, 'playwright.config.ts'); runs.push(secondMain);
    assert.equal(secondMain.code, 1, secondMain.output);
    assert.equal(await readFile(partsSentinel, 'utf8'), 'parts-trace-must-survive-main\n');
    assert.equal(await sha256(partsTrace), partsTraceHash);
    await assert.rejects(readFile(mainSentinel, 'utf8'));
    const replacedMainTrace = await findTrace(mainDir); assert.ok(replacedMainTrace, 'main config did not recreate its own failure trace');

    assert.equal(await listOrNull(path.join(frontendRoot, 'test-results')), userMain);
    assert.equal(await listOrNull(path.join(frontendRoot, partsRelative)), userParts);
    const repoPath = `frontend/${partsRelative}/trace.zip`;
    assert.match(execFileSync('git', ['check-ignore', '-v', '--', repoPath], { cwd: repoRoot, encoding: 'utf8' }), /test-results/);
    assert.match(readFileSync(path.join(repoRoot, '.gitignore'), 'utf8'), new RegExp(`^${repoPath.slice(0, repoPath.lastIndexOf('/'))}/$`, 'm'));
    const rules = readFileSync(path.join(repoRoot, '.dockerignore'), 'utf8');
    const prevRules = rules.split('\n').filter((l) => l.trim() !== '**/test-results*').join('\n');
    assert.equal(dockerExcludes(prevRules, repoPath), false);
    assert.equal(dockerExcludes(rules, repoPath), true);
    assert.equal(dockerExcludes(rules, 'frontend/playwright.parts.config.ts'), false);
    assert.equal(dockerExcludes(rules, 'frontend/test-results/trace.zip'), true);
    const workflow = readFileSync(path.join(repoRoot, '.github/workflows/ci.yml'), 'utf8');
    assert.match(workflow, /name: Playwright parts output isolation[\s\S]*playwright\.parts-output-isolation\.test\.mjs/);
    assert.equal(workflow.includes('path: frontend/test-results/'), false);
    assert.equal(workflow.includes('path: frontend/test-results\n'), false);

    if (evidenceDir) {
      await mkdir(evidenceDir, { recursive: true });
      await writeFile(path.join(evidenceDir, 'main-first-trace.zip'), mainTraceBytes);
      await writeFile(path.join(evidenceDir, 'parts-trace.zip'), await readFile(partsTrace));
      await writeFile(path.join(evidenceDir, 'main-second-trace.zip'), await readFile(replacedMainTrace));
      await writeFile(path.join(evidenceDir, 'report.json'), JSON.stringify({
        mainOutputDir: 'test-results', partsOutputDir: parts.outputDir, mainTraceHash, partsTraceHash, replacedMainTraceHash: await sha256(replacedMainTrace),
        runs: runs.map(({ config, code }) => ({ config, code })),
        files: { mainAfterParts: mainFilesAfterParts, partsAfterSecondMain: (await walk(partsDir)).map((f) => path.relative(root, f)), mainAfterSecondRun: (await walk(mainDir)).map((f) => path.relative(root, f)) },
      }, null, 2));
    }
  } finally {
    await rm(root, { recursive: true, force: true });
    if (evidenceDir && runs.length) {
      await mkdir(evidenceDir, { recursive: true });
      await writeFile(path.join(evidenceDir, 'playwright.log'), runs.map((r) => `## ${r.config} exit ${r.code}\n${r.output}`).join('\n'));
    }
  }
});
