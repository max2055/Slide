import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const rules = [
  ['private-key', /-----BEGIN\s+(?:(?:RSA|EC|OPENSSH|ENCRYPTED)\s+)?PRIVATE\s+KEY-----/g],
  ['jwt', /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g],
  ['bearer', /\bBearer\s+[A-Za-z0-9._~+/=-]{24,}/gi],
  ['api-key', /\b(?:sk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})/g],
  ['credential-url', /\b[a-z][a-z0-9+.-]*:\/\/[^\s/@:]+:[^\s/@]+@[^\s/]+/gi],
  ['credential-field', /["']?\b(?:api[_-]?key|access[_-]?token|client[_-]?secret|jwt[_-]?secret(?:[_-]?key)?|db[_-]?password|password|passwd|pwd)["']?\s*[:=]\s*(?:"((?:\\[^\r\n]|[^"\\\r\n]){12,})"|'((?:\\[^\r\n]|[^'\\\r\n]){12,})')/gi],
  ['credential-field-unquoted', /^[ \t]*(?:api[_-]?key|access[_-]?token|client[_-]?secret|jwt[_-]?secret(?:[_-]?key)?|db[_-]?password|password|passwd|pwd)\s*[:=][ \t]*([a-z0-9_+./=-]{12,})/gim],
  ['credential-field-multiline', /\b(?:api[_-]?key|access[_-]?token|client[_-]?secret|jwt[_-]?secret(?:[_-]?key)?|db[_-]?password|password|passwd|pwd)\s*:\s*[|>][-+]?[ \t]*\r?\n[ \t]+[^\s]{12,}/gi],
];

// Decode percent escapes while retaining offsets in the original text. Encoded
// line breaks must not corrupt the reported source location.
function decodeWithOffsets(text) {
  let decoded = '';
  const offsets = [];
  for (let i = 0; i < text.length; i++) {
    offsets.push(i);
    if (text[i] === '%' && /^[0-9a-f]{2}$/i.test(text.slice(i + 1, i + 3))) {
      decoded += String.fromCharCode(parseInt(text.slice(i + 1, i + 3), 16));
      i += 2;
    } else decoded += text[i];
  }
  return { text: decoded, offsets };
}

function isInjectedAssignment(file, text, match) {
  if (!/\.sh$/i.test(file) || !match[1]
    || !/^\$\{[A-Z_][A-Z0-9_]*(?::?\?[^}"'`\\$]*)?\}$/.test(match[1])) return false;
  const start = text.lastIndexOf('\n', match.index - 1) + 1;
  const end = text.indexOf('\n', match.index);
  const line = text.slice(start, end < 0 ? undefined : end);
  // Only complete assignments, with no concatenation or trailing shell syntax.
  if (!/^[ \t]*(?:export[ \t]+)?[A-Za-z_][A-Za-z0-9_]*="[^"\\]*"[ \t]*$/.test(line)) return false;
  // Earlier unknown syntax can leave us inside quotes, heredocs, functions, etc.
  // Accept only blank/comment lines and plain unquoted assignments before it.
  return text.slice(0, start).split('\n').every(previous =>
    /^[ \t]*(?:#.*|(?:export[ \t]+)?[A-Za-z_][A-Za-z0-9_]*=[A-Za-z0-9_./-]*)?$/.test(previous));
}

export function inspectSecrets(file, text) {
  const views = [{ text, offsets: undefined }, decodeWithOffsets(text)];
  const findings = new Map();
  for (const view of views) {
    for (const [rule, pattern] of rules) {
      pattern.lastIndex = 0;
      for (const match of view.text.matchAll(pattern)) {
        // Fail closed outside a small, provable shell subset. In particular,
        // never infer execution context from a .sh suffix or a matching suffix.
        if (rule === 'credential-field' && isInjectedAssignment(file, view.text, match)) continue;
        const offset = view.offsets?.[match.index] ?? match.index;
        const line = text.slice(0, offset).split('\n').length;
        const fingerprint = createHash('sha256').update(JSON.stringify([file, rule, match[0]])).digest('hex');
        findings.set(`${rule}:${offset}`, { path: file, line, rule, fingerprint });
      }
    }
  }
  return [...findings.values()].sort((a, b) => a.line - b.line || a.rule.localeCompare(b.rule));
}

export function inspectKnownValues(file, text, values) {
  if (!Array.isArray(values) || values.some(value => typeof value !== 'string' || !value.length)) {
    throw new Error('INVALID_KNOWN_VALUES');
  }
  const lines = new Set();
  for (const value of new Set(values)) {
    for (let offset = text.indexOf(value); offset !== -1; offset = text.indexOf(value, offset + value.length)) {
      lines.add(text.slice(0, offset).split('\n').length);
    }
  }
  return [...lines].sort((left, right) => left - right)
    .map(line => ({ path: file, line, rule: 'known-value' }));
}

const gitBufferLimit = 128 * 1024 * 1024;

function* committedFiles(runGit, ref, batch) {
  const entries = runGit(['ls-tree', '-rlz', ref]).toString().split('\0').filter(Boolean);
  const blobs = [];
  let bytes = 0;
  function* readBatch() {
    if (!blobs.length) return;
    const buffer = runGit(['cat-file', '--batch'], Buffer.from(blobs.map(blob => `${blob.id}\n`).join('')));
    let offset = 0;
    for (const { file, id, size } of blobs) {
      const lineEnd = buffer.indexOf(10, offset);
      if (lineEnd < 0 || buffer.toString('ascii', offset, lineEnd) !== `${id} blob ${size}`) {
        throw new Error('INVALID_GIT_BLOB_HEADER');
      }
      offset = lineEnd + 1 + size;
      if (buffer[offset] !== 10) throw new Error('INVALID_GIT_BLOB_LENGTH');
      yield [file, buffer.subarray(lineEnd + 1, offset)];
      offset++;
    }
    if (offset !== buffer.length) throw new Error('UNEXPECTED_GIT_BLOB_DATA');
    blobs.length = 0;
    bytes = 0;
  }
  for (const entry of entries) {
    const separator = entry.indexOf('\t');
    const file = entry.slice(separator + 1);
    const [, type, id, length] = entry.slice(0, separator).trim().split(/\s+/);
    const size = Number(length);
    if (!batch || type !== 'blob' || size >= gitBufferLimit - 128) {
      yield* readBatch();
      yield [file, runGit(['show', `${ref}:${file}`])];
      continue;
    }
    if (!Number.isSafeInteger(size) || size < 0 || !/^[a-f0-9]+$/.test(id)) throw new Error('INVALID_GIT_TREE_ENTRY');
    const responseSize = size + 128;
    if (bytes + responseSize > gitBufferLimit / 2 || blobs.length === 128) yield* readBatch();
    blobs.push({ file, id, size });
    bytes += responseSize;
  }
  yield* readBatch();
}

export function scanRepository({ cwd = process.cwd(), base, head, knownValues = [], batch = true } = {}) {
  const runGit = (args, input) => execFileSync('git', args, {
    cwd, input, encoding: 'buffer', maxBuffer: gitBufferLimit, stdio: ['pipe', 'pipe', 'pipe'],
  });
  const git = (...args) => runGit(args);
  const commit = ref => git('rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`).toString().trim();
  if (head && !base) throw new Error('BASE_REQUIRED');
  const baseCommit = base ? commit(base) : undefined;
  const headCommit = head ? commit(head) : undefined;
  const treePaths = ref => git('ls-tree', '-r', '--name-only', '-z', ref).toString().split('\0').filter(Boolean);
  const oldPaths = new Set(baseCommit ? treePaths(baseCommit) : []);
  const findings = [];
  const binaryPaths = [];
  let textFiles = 0;
  function* workingFiles() {
    const paths = new Set(git('ls-files', '--cached', '--others', '--exclude-standard', '-z').toString().split('\0').filter(Boolean));
    for (const file of paths) {
      try {
        if (!lstatSync(`${cwd}/${file}`).isFile()) throw new Error('NON_REGULAR_SCAN_INPUT');
        yield [file, readFileSync(`${cwd}/${file}`)];
      }
      catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    }
  }
  const files = headCommit ? committedFiles(runGit, headCommit, batch) : workingFiles();
  for (const [file, bytes] of files) {
    if (bytes.includes(0)) { binaryPaths.push(file); continue; }
    textFiles++;
    const text = bytes.toString('utf8');
    findings.push(...inspectKnownValues(file, text, knownValues));
    const current = inspectSecrets(file, text);
    const previous = new Map();
    if (baseCommit && current.length && oldPaths.has(file)) {
      for (const finding of inspectSecrets(file, git('show', `${baseCommit}:${file}`).toString('utf8'))) {
        previous.set(finding.fingerprint, (previous.get(finding.fingerprint) ?? 0) + 1);
      }
    }
    for (const finding of current) {
      const remaining = previous.get(finding.fingerprint) ?? 0;
      if (remaining) previous.set(finding.fingerprint, remaining - 1);
      else findings.push(finding);
    }
  }
  return { mode: baseCommit ? 'incremental' : 'full', base: baseCommit ?? null, head: headCommit ?? null, textFiles, binaryPaths, findings };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const args = process.argv.slice(2);
    const exact = args[0] === '--known-values-stdin';
    if (exact) args.shift();
    const knownValues = exact ? JSON.parse(readFileSync(0, 'utf8')) : [];
    if (exact && (!Array.isArray(knownValues) || !knownValues.length)) throw new Error();
    let base, head;
    if (args.length) {
      if (![2, 4].includes(args.length) || args[0] !== '--base' || (args.length === 4 && args[2] !== '--head')) throw new Error();
      base = args[1]; head = args[3];
    }
    const result = scanRepository({ base, head, knownValues, batch: process.env.CI_BENCHMARK_LEGACY !== 'true' });
    // Structured output contains positions and fingerprints only, never matches.
    console.log(JSON.stringify(result, null, 2));
    process.exitCode = result.findings.length ? 1 : 0;
  } catch {
    console.error('SECRET_SCAN_FAILED: verify arguments, Git refs and readable files.');
    process.exitCode = 2;
  }
}
