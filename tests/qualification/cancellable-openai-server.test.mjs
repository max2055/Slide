import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../..', import.meta.url));
const BODY_OVER = 2_000_001;
let child, port, stderr = '';

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      probe.close(() => resolve(typeof address === 'object' && address ? address.port : 0));
    });
  });
}

function post(body, { read = 'end' } = {}) {
  const payload = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port, method: 'POST', path: '/v1/chat/completions',
      headers: { 'content-type': 'application/json', 'content-length': payload.length, connection: 'close' },
    }, (response) => {
      if (read === 'first') {
        response.once('data', (chunk) => resolve({ status: response.statusCode, headers: response.headers, body: chunk.toString('utf8'), close: () => req.destroy() }));
        return;
      }
      const chunks = [];
      response.on('data', (c) => chunks.push(c));
      response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject); req.end(payload);
  });
}

async function assertStreamsFirst(content, pattern = /working /) {
  const res = await post({ stream: true, messages: [{ role: 'user', content }] }, { read: 'first' });
  assert.equal(res.status, 200); assert.equal(res.headers['content-type'], 'text/event-stream'); assert.match(res.body, pattern);
  res.close();
}

before(async () => {
  port = await freePort();
  const env = { ...process.env, QUALIFICATION_CANCELLABLE_LLM_PORT: String(port) };
  delete env.NO_COLOR; delete env.FORCE_COLOR;
  child = spawn(process.execPath, ['scripts/qualification/cancellable-openai-server.mjs'], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stderr.on('data', (c) => { stderr += c; });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('mock did not listen')), 5000);
    let output = '';
    child.stdout.on('data', (c) => { output += c; if (output.includes(`listening on ${port}`)) { clearTimeout(timer); resolve(); } });
    child.once('exit', (code) => { clearTimeout(timer); reject(new Error(`mock exited before ready: ${code}`)); });
  });
});

after(() => { if (child && child.exitCode === null) child.kill('SIGTERM'); });

test('malformed JSON, message shape, and read failures stay on this mock and the next request still streams', async () => {
  for (const body of ['{', 'not-json', '', 'null', '[]']) assert.equal((await post(body)).status, 400, body);
  for (const body of [
    { messages: {} }, { messages: [null] }, { messages: ['text'] }, { messages: [1] }, { messages: [{}] },
    { messages: [{ role: 1, content: 'x' }] }, { messages: [{ role: 'user', content: 1 }] },
    { messages: [{ role: 'user', content: { text: 'x' } }] }, { messages: [null, { role: 'user', content: 'later' }] },
  ]) assert.equal((await post(body)).status, 400, JSON.stringify(body));

  const truncated = await new Promise((resolve, reject) => {
    let buf = '';
    const socket = net.connect(port, '127.0.0.1', () => socket.end('POST /v1/chat/completions HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 40\r\nConnection: close\r\n\r\n{"mess'));
    const timer = setTimeout(() => { socket.destroy(); reject(new Error('truncated read timed out')); }, 3000);
    socket.on('data', (c) => { buf += c; });
    socket.on('error', (e) => { clearTimeout(timer); reject(e); });
    socket.on('close', () => { clearTimeout(timer); resolve(buf); });
  });
  assert.match(truncated, /^HTTP\/1\.1 400 /);

  await new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/v1/chat/completions', headers: { 'content-length': 100, connection: 'close' } });
    req.on('error', () => resolve()); req.write('{"messages":');
    setTimeout(() => req.destroy(), 30); setTimeout(resolve, 150);
  });

  await assertStreamsFirst('hello');
  assert.equal(child.exitCode, null); assert.equal(stderr, '');
});

test('body limit still returns 413 and a later legal request is served', async () => {
  const body = Buffer.concat([Buffer.from('{"messages":[{"role":"user","content":"'), Buffer.alloc(BODY_OVER, 0x61), Buffer.from('"}]}')]);
  assert.equal((await post(body)).status, 413);
  await assertStreamsFirst('after-limit');
});

test('cancelling the open SSE stream leaves the mock able to stream again', async () => {
  await assertStreamsFirst('cancel-me', /qualification-cancellable/);
  await new Promise((r) => setTimeout(r, 400));
  await assertStreamsFirst('after-cancel');
  assert.equal(child.exitCode, null); assert.equal(stderr, '');
});

test('controlled qualification scenarios still complete without a real model', async () => {
  const key = 'runtime-qualification:length:max-289';
  const first = await post({ stream: true, messages: [{ role: 'user', content: key }] });
  assert.equal(first.status, 200); assert.equal(first.headers['content-type'], 'text/event-stream');
  assert.match(first.body, /第一段。/); assert.match(first.body, /"finish_reason":"length"/); assert.match(first.body, /data: \[DONE\]/);
  const second = await post({ stream: true, messages: [{ role: 'user', content: key }] });
  assert.match(second.body, /第二段。/); assert.match(second.body, /"finish_reason":"stop"/);
});

test('MAX-681 R4 non-streaming SQL review completes and cancellation streaming stays open', { timeout: 3000 }, async () => {
  for (const streamOption of [{ stream: false }, {}]) {
    const result = await post({ ...streamOption, messages: [{ role: 'user', content: 'UPDATE controlled_counter SET value = value + 1' }] });
    assert.equal(result.status, 200); assert.equal(result.headers['content-type'], 'application/json');
    const body = JSON.parse(result.body);
    assert.equal(body.choices[0].finish_reason, 'stop');
    assert.equal(JSON.parse(body.choices[0].message.content).risk_level, 'high');
    assert.equal(body.usage.total_tokens, 0);
  }
  await assertStreamsFirst('still-cancellable');
});
