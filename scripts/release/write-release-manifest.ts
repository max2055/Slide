import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';

const [destination, version, commit] = process.argv.slice(2);
if (!destination || !version || !/^[a-f0-9]{40}$/.test(commit ?? '')) throw new Error('RELEASE_ARGUMENTS_INVALID');
const paths = (process.env.SLIDE_SOURCE_PATHS ?? '').split(',').map(p => p.trim()).filter(Boolean);
const git = (args: string[], maxBuffer: number, overflow: string) => {
  try { return execFileSync('git', args, { encoding: 'utf8', maxBuffer, timeout: 30_000 }); }
  catch (err) { if (typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'ENOBUFS') throw new Error(overflow); throw err; }
};

let source;
if (paths.length) {
  const { createSourceBinding } = await import('../../apps/db-ops-api/src/platform/deployment-binding.js');
  const { assertSourcePath, MAX_FILE_BYTES, MAX_FILES, MAX_SNAPSHOT_BYTES } = await import('../../apps/db-ops-api/src/platform/source-snapshot-service.js');
  const TREE_LIST_BYTES = MAX_FILES * 513, TREE_ENTRY_METADATA_BYTES = 79;
  let pathBytes = 0;
  const entries = git(['ls-tree', '--full-tree', '-r', '-z', commit], TREE_LIST_BYTES + MAX_FILES * TREE_ENTRY_METADATA_BYTES, 'SOURCE_FILE_COUNT_INVALID').split('\0').filter(Boolean).map(entry => {
    const match = /^[0-7]{6} [a-z]+ ([a-f0-9]{40,64})\t([\s\S]+)$/.exec(entry);
    if (!match) throw new Error('SOURCE_BLOB_INVALID');
    pathBytes += Buffer.byteLength(match[2]) + 1;
    return { oid: match[1], path: match[2] };
  });
  if (pathBytes > TREE_LIST_BYTES) throw new Error('SOURCE_FILE_COUNT_INVALID');
  const selected = entries.filter(({ path }) => {
    if (!paths.some(prefix => path.startsWith(prefix))) return false;
    try { assertSourcePath(path); return true; } catch { return false; }
  });
  if (!selected.length || selected.length > MAX_FILES) throw new Error('SOURCE_FILE_COUNT_INVALID');
  const input = selected.map(({ oid }) => `${oid}\n`).join('');
  const headers = execFileSync('git', ['cat-file', '--batch-check'], { input, encoding: 'utf8', maxBuffer: MAX_FILES * 100, timeout: 30_000 }).trimEnd().split('\n');
  let total = 0;
  const sizes = headers.map(header => {
    const match = /^([a-f0-9]{40,64}) blob (\d+)$/.exec(header);
    if (!match) throw new Error('SOURCE_BLOB_INVALID');
    const size = Number(match[2]);
    if (size > MAX_FILE_BYTES) throw new Error('SOURCE_FILE_TOO_LARGE');
    total += size; return size;
  });
  if (headers.length !== selected.length) throw new Error('SOURCE_BLOB_INVALID');
  if (total > MAX_SNAPSHOT_BYTES) throw new Error('SOURCE_SNAPSHOT_TOO_LARGE');
  const batch = execFileSync('git', ['cat-file', '--batch'], { input, maxBuffer: MAX_SNAPSHOT_BYTES + MAX_FILES * 100, timeout: 30_000 });
  let offset = 0;
  const files = selected.map(({ path }, index) => {
    const boundary = batch.indexOf(10, offset);
    if (boundary < offset || batch.toString('ascii', offset, boundary) !== headers[index]) throw new Error('SOURCE_BLOB_INVALID');
    const start = boundary + 1, end = start + sizes[index];
    if (end >= batch.length || batch[end] !== 10) throw new Error('SOURCE_BLOB_INVALID');
    offset = end + 1; return { path, content: batch.toString('utf8', start, end) };
  });
  if (offset !== batch.length) throw new Error('SOURCE_BLOB_INVALID');
  source = createSourceBinding(version, commit, paths, files);
}
writeFileSync(destination, JSON.stringify({ version, commit, node: process.version, source }, null, 2) + '\n', { flag: 'wx' });
