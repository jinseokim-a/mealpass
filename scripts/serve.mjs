// Minimal static server for checking web/ locally.
import { readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'web');
const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

function parsePort(argv) {
  const { values } = parseArgs({ args: argv, options: { port: { type: 'string' } } });
  const text = values.port ?? process.env.PORT ?? '4173';
  const port = /^\d+$/.test(text) ? Number(text) : NaN;
  if (!(port >= 1 && port <= 65_535)) throw new Error('port must be a whole number from 1 to 65535');
  return port;
}

/** Absolute path for a request target, or null when it is malformed or outside web/. */
function resolveTarget(url) {
  let pathname;
  try {
    pathname = decodeURIComponent(url.split(/[?#]/, 1)[0]);
  } catch {
    return null;
  }
  if (!pathname.startsWith('/') || pathname.includes('\0')) return null;
  const file = path.normalize(path.join(webRoot, pathname));
  return file === webRoot || file.startsWith(webRoot + path.sep) ? file : null;
}

/** File content and type, or null when there is no such file. */
function loadFile(target) {
  const isDirectory = statSync(target, { throwIfNoEntry: false })?.isDirectory();
  const file = isDirectory ? path.join(target, 'index.html') : target;
  if (!statSync(file, { throwIfNoEntry: false })?.isFile()) return null;
  const type = CONTENT_TYPES[path.extname(file).toLowerCase()] ?? 'application/octet-stream';
  return { body: readFileSync(file), type };
}

function handleRequest(request, response) {
  const send = (status, body, type = 'text/plain; charset=utf-8', headers = {}) => {
    response.writeHead(status, {
      'Content-Type': type,
      'Content-Length': Buffer.byteLength(body),
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
      ...headers,
    });
    response.end(request.method === 'HEAD' ? undefined : body);
  };

  if (request.method !== 'GET' && request.method !== 'HEAD') {
    send(405, 'Method not allowed\n', undefined, { Allow: 'GET, HEAD' });
    return;
  }
  try {
    const target = resolveTarget(request.url);
    const found = target === null ? null : loadFile(target);
    if (found === null) send(404, 'Not found\n');
    else send(200, found.body, found.type);
  } catch {
    send(500, 'The file could not be read\n');
  }
}

let port;
try {
  port = parsePort(process.argv.slice(2));
} catch (error) {
  console.error(`${error.message}\nUsage: npm run web:dev -- [--port <n>]`);
  process.exit(1);
}
const host = process.env.HOST || '127.0.0.1';

const server = createServer(handleRequest);
server.on('error', (error) => {
  console.error(error.code === 'EADDRINUSE'
    ? `Port ${port} is already in use; choose another with --port <n>`
    : `Server failed: ${error.message}`);
  process.exit(1);
});
server.listen(port, host, () => console.log(`MealPass dashboard: http://${host}:${port}/`));

for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => process.exit(0));
