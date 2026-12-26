import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../..', import.meta.url));
const probePy = String.raw`import importlib.util, json, os, socket, sys, tempfile
from pathlib import Path
spec = importlib.util.spec_from_file_location('tracker', 'scripts/qualification/serve-e2e-tracker.py')
tracker = importlib.util.module_from_spec(spec); spec.loader.exec_module(tracker)
with tempfile.TemporaryDirectory(prefix='tracker-d1-') as work:
    mode = sys.argv[1]; target = Path(work) / mode
    if mode == 'unset': os.environ.pop('SERVE_E2E_DIAGNOSTICS_FILE', None)
    else:
        if mode == 'missing': target = target / 'missing' / 'lifecycle'
        elif mode == 'unwritable': target = Path('/dev/null/lifecycle')
        elif mode == 'directory': target.mkdir()
        else: target.touch()
        os.environ['SERVE_E2E_DIAGNOSTICS_FILE'] = str(target)
    class Collector:
        calls = 0
        def collect(self):
            self.calls += 1
            if mode == 'after-collect': target.unlink(); target.mkdir()
            return [12345]
    collector = Collector(); server, client = socket.socketpair(); client.settimeout(2)
    try:
        client.sendall(b'{"op":"collect"}\n'); tracker.handle_connection(collector, server); server.close()
        payload = b''
        while chunk := client.recv(4096): payload += chunk
        assert collector.calls == 1 and payload.count(b'\n') == 1 and json.loads(payload) == {'ok': True, 'pids': [12345]}, (mode, collector.calls, payload)
        print('PASS', mode, 'collect_calls=1 responses=1')
    finally: server.close(); client.close()
`;

for (const mode of ['unset', 'missing', 'unwritable', 'directory', 'after-collect']) {
  test(`MAX-590 D1: ${mode} destination preserves collect and exactly one RPC response`, () => {
    const res = spawnSync('python3', ['-c', probePy, mode], { cwd: root, encoding: 'utf8', timeout: 10_000 });
    assert.equal(res.status, 0, `${res.error ?? ''}\n${res.stdout}\n${res.stderr}`);
    assert.match(res.stdout, new RegExp(`PASS ${mode} collect_calls=1 responses=1`));
  });
}
