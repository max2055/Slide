import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';

const SERVER_PATH = fileURLToPath(new URL('../server.ts', import.meta.url));

describe('94-03-01: Backend API endpoints for docs serving', () => {
  const source = readFileSync(SERVER_PATH, 'utf-8');

  it.each([
    ['GET /api/docs/list endpoint', "fastify.get('/api/docs/list'"],
    ['GET /api/docs/files/:file endpoint', "fastify.get('/api/docs/files/:file'"],
    ['.html list filter', "f.endsWith('.html')"],
    ['path traversal guard ".."', "file.includes('..')"],
    ['path traversal guard "/"', "file.includes('/')"],
    ['path traversal guard "\\"', "file.includes('\\\\')"],
    ['non-html rejection', "!file.endsWith('.html')"],
    ['400 status', '400'],
    ['404 status', '404'],
    ['404 message', 'Document not found'],
    ['DOC_TITLES mapping', 'DOC_TITLES'],
    ['docs directory', 'docs'],
    ['slide subdirectory', 'slide'],
  ])('includes %s', (_label, snippet) => expect(source).toContain(snippet));
});
