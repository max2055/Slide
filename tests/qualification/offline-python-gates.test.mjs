// Regression for #403 / MAX-283. All writes stay in disposable synthetic trees.
// Included by CI's node --test tests/qualification/*.test.mjs entry point.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const root = fileURLToPath(new URL('../../', import.meta.url));
const freezePath = 'tests/qualification/freeze-token-calibration.py';
const corpusPath = 'packages/agent-core/src/__tests__/fixtures/token-calibration-v1.json';
const modes = [
  { name: 'normal', args: [], optimize: '' },
  { name: '-O', args: ['-O'], optimize: '' },
  { name: '-OO', args: ['-OO'], optimize: '' },
  { name: 'PYTHONOPTIMIZE=1', args: [], optimize: '1' },
  { name: 'PYTHONOPTIMIZE=2', args: [], optimize: '2' },
];

function python(cwd, mode, args, extraEnv = {}) {
  const result = spawnSync('python3', ['-B', ...mode.args, ...args], {
    cwd, encoding: 'utf8', timeout: 30_000,
    env: { ...process.env, PYTHONOPTIMIZE: mode.optimize, ...extraEnv },
  });
  if (process.env.OFFLINE_GATE_TRACE) {
    appendFileSync(process.env.OFFLINE_GATE_TRACE, JSON.stringify({
      mode: mode.name, args, status: result.status, stdout: result.stdout, stderr: result.stderr,
    }) + '\n');
  }
  assert.ifError(result.error);
  assert.equal(result.signal, null, result.stderr);
  return result;
}

function unchanged(path, expected) {
  const hash = bytes => createHash('sha256').update(bytes).digest('hex');
  assert.equal(hash(readFileSync(path)), hash(expected), 'frozen file changed');
}

function rejected(result, diagnostic) {
  assert.notEqual(result.status, 0, `unexpected acceptance: ${result.stdout}`);
  assert.doesNotMatch(result.stdout, /PASS:|Frozen \d+ samples/);
  assert.match(result.stderr, diagnostic);
}

function sandbox(t) {
  const dir = mkdtempSync(join(tmpdir(), 'slide-offline-gates-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('freeze CLI checks tokenizer version before encoding or overwriting frozen corpus', async (t) => {
  const dir = sandbox(t);
  const script = join(dir, freezePath);
  mkdirSync(dirname(script), { recursive: true });
  cpSync(join(root, freezePath), script);
  const corpus = join(dir, corpusPath);
  mkdirSync(dirname(corpus), { recursive: true });
  const sentinel = Buffer.from('previous frozen corpus\n');
  const stubPath = join(dirname(script), 'tiktoken.py');
  for (const mode of modes) {
    for (const version of ['0.11.0', '0.13.0', null]) {
      await t.test(`${mode.name}: rejects tokenizer ${version ?? 'missing version'}; corpus unchanged`, () => {
        writeFileSync(corpus, sentinel);
        // A functional stub makes optimized bypass return zero and overwrite,
        // rather than hiding the defect behind a missing tokenizer API.
        writeFileSync(stubPath, `${version === null ? '' : `__version__ = '${version}'\n`}
class Encoding:
    def encode(self, payload, disallowed_special=()):
        return [1]
def get_encoding(name):
    print('ENCODING_REACHED')
    return Encoding()
`);
        const result = python(dir, mode, [freezePath], { PYTHONPATH: dirname(script) });
        rejected(result, /tiktoken|tokenizer/);
        assert.doesNotMatch(result.stdout, /ENCODING_REACHED/);
        unchanged(corpus, sentinel);
      });
    }
    await t.test(`${mode.name}: pinned tokenizer reaches generation (controlled stub)`, () => {
      writeFileSync(stubPath, `__version__ = '0.12.0'
class Encoding:
    def encode(self, payload, disallowed_special=()):
        return [1]
def get_encoding(name):
    return Encoding()
`);
      const result = python(dir, mode, [freezePath], { PYTHONPATH: dirname(script) });
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /Frozen 140 samples/);
      assert.equal(JSON.parse(readFileSync(corpus)).sampleCount, 140);
    });
  }
});
