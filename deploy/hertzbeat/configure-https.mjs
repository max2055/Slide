import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

function httpsOrigin(raw) {
  const url = new URL(raw);
  if (url.protocol !== 'https:' || ![url.origin, url.origin + '/'].includes(raw)) throw new Error('Canonical HTTPS origin required');
  return url.origin;
}

const [, , slide, viewer, output] = process.argv;
if (!slide || !viewer || !output) throw new Error('Usage: configure-https.mjs SLIDE_ORIGIN VIEWER_ORIGIN OUTPUT_DIRECTORY');
const slideOrigin = httpsOrigin(slide);
const viewerOrigin = httpsOrigin(viewer);
if (slideOrigin === viewerOrigin) throw new Error('Slide and the viewer require different HTTPS origins');
const base = new URL('../../frontend/nginx.conf', import.meta.url);
const frontend = await readFile(base, 'utf8');
const marker = "frame-ancestors 'none'; form-action";
if (frontend.split(marker).length !== 2) throw new Error('Cannot apply viewer policy to this Slide nginx base configuration');
await mkdir(output, { recursive: true });
await writeFile(join(output, 'slide.conf'),
  frontend.replace(marker, `frame-ancestors 'none'; frame-src ${viewerOrigin}; form-action`), { flag: 'wx' });
await writeFile(join(output, 'viewer.conf'), `server {
  listen 8443 ssl;
  ssl_certificate /etc/nginx/tls/tls.crt;
  ssl_certificate_key /etc/nginx/tls/tls.key;
  ssl_protocols TLSv1.2 TLSv1.3;
  root /usr/share/nginx/html;
  index index.html;
  add_header Content-Security-Policy "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'none'; worker-src 'self'; frame-ancestors ${slideOrigin}; base-uri 'self'; form-action 'none'" always;
  add_header Referrer-Policy "no-referrer" always;
  add_header X-Content-Type-Options "nosniff" always;
  location / { try_files $uri $uri/ =404; }
}
`, { flag: 'wx' });
