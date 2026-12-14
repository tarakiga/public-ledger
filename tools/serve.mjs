#!/usr/bin/env node
/*
 * Tiny static file server for local preview. No dependencies.
 * Usage: node tools/serve.mjs [port]      (default 4173)
 * Serves the repository root on 127.0.0.1 only. Not for production.
 */
import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join, normalize, extname, sep } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = parseInt(process.argv[2], 10) || 4173;
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.ico': 'image/x-icon', '.csv': 'text/csv; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8', '.txt': 'text/plain; charset=utf-8', '.yml': 'text/yaml; charset=utf-8'
};

const server = createServer(async (req, res) => {
  const send = (code, body, type) => { res.writeHead(code, { 'Content-Type': type || 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }); res.end(req.method === 'HEAD' ? undefined : body); };
  if (req.method !== 'GET' && req.method !== 'HEAD') return send(405, 'Method not allowed');
  let path;
  try { path = decodeURIComponent(new URL(req.url, 'http://localhost').pathname); } catch (err) { return send(400, 'Bad request'); }
  let file = normalize(join(ROOT, path));
  if (file !== ROOT && !file.startsWith(ROOT + sep)) return send(403, 'Forbidden');
  if (path.split('/').some(s => s.startsWith('.') && s.length > 1 && s !== '.nojekyll')) return send(404, 'Not found');
  try {
    if ((await stat(file)).isDirectory()) file = join(file, 'index.html');
    const body = await readFile(file);
    send(200, body, TYPES[extname(file).toLowerCase()] || 'application/octet-stream');
  } catch (err) { send(404, 'Not found: ' + path); }
});

server.on('error', err => { console.error(err.code === 'EADDRINUSE' ? 'Port ' + PORT + ' is already in use. Try: node tools/serve.mjs ' + (PORT + 1) : String(err)); process.exit(1); });
server.listen(PORT, '127.0.0.1', () => { console.log('Serving ' + ROOT + '\n  http://localhost:' + PORT + '/\n  process id ' + process.pid + ' (Ctrl+C to stop)'); });
