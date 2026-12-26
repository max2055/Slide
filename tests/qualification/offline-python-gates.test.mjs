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
  { name: 'normal', args: [], optimize: '' }, { name: '-O', args: ['-O'], optimize: '' },
  { name: '-OO', args: ['-OO'], optimize: '' }, { name: 'PYTHONOPTIMIZE=1', args: [], optimize: '1' },
  { name: 'PYTHONOPTIMIZE=2', args: [], optimize: '2' },
];
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');

function python(cwd, mode, args, extraEnv = {}) {
  const result = spawnSync('python3', ['-B', ...mode.args, ...args], {
    cwd, encoding: 'utf8', timeout: 30_000, env: { ...process.env, PYTHONOPTIMIZE: mode.optimize, ...extraEnv },
  });
  if (process.env.OFFLINE_GATE_TRACE) {
    appendFileSync(process.env.OFFLINE_GATE_TRACE, JSON.stringify({ mode: mode.name, args, status: result.status, stdout: result.stdout, stderr: result.stderr }) + '\n');
  }
  assert.ifError(result.error); assert.equal(result.signal, null, result.stderr);
  return result;
}

const makeStub = (version, logEncode) => `${version === null ? '' : `__version__ = '${version}'\n`}class Encoding:\n  def encode(self, payload, disallowed_special=()): return [1]\ndef get_encoding(name):\n${logEncode ? "  print('ENCODING_REACHED')\n" : ''}  return Encoding()\n`;

test('freeze CLI checks tokenizer version before encoding or overwriting frozen corpus', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'slide-offline-gates-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const script = join(dir, freezePath), corpus = join(dir, corpusPath), stubPath = join(dirname(script), 'tiktoken.py');
  mkdirSync(dirname(script), { recursive: true }); mkdirSync(dirname(corpus), { recursive: true });
  cpSync(join(root, freezePath), script);
  const sentinel = Buffer.from('previous frozen corpus\n');
  for (const mode of modes) {
    for (const version of ['0.11.0', '0.13.0', null]) {
      await t.test(`${mode.name}: rejects tokenizer ${version ?? 'missing version'}; corpus unchanged`, () => {
        writeFileSync(corpus, sentinel); writeFileSync(stubPath, makeStub(version, true));
        const res = python(dir, mode, [freezePath], { PYTHONPATH: dirname(script) });
        assert.notEqual(res.status, 0, `unexpected acceptance: ${res.stdout}`);
        assert.doesNotMatch(res.stdout, /PASS:|Frozen \d+ samples|ENCODING_REACHED/);
        assert.match(res.stderr, /tiktoken|tokenizer/);
        assert.equal(sha(readFileSync(corpus)), sha(sentinel), 'frozen file changed');
      });
    }
    await t.test(`${mode.name}: pinned tokenizer reaches generation (controlled stub)`, () => {
      writeFileSync(stubPath, makeStub('0.12.0', false));
      const res = python(dir, mode, [freezePath], { PYTHONPATH: dirname(script) });
      assert.equal(res.status, 0, res.stderr);
      assert.match(res.stdout, /Frozen 140 samples/);
      assert.equal(JSON.parse(readFileSync(corpus)).sampleCount, 140);
    });
  }
});
