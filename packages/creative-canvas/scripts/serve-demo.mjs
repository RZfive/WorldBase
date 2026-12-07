import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../examples/workbench/', import.meta.url));
const files = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/index.html', ['index.html', 'text/html; charset=utf-8']],
  ['/workbench.css', ['workbench.css', 'text/css; charset=utf-8']],
  ['/workbench.js', ['workbench.js', 'text/javascript; charset=utf-8']],
  ['/preview.png', ['preview.png', 'image/png']],
]);
const port = Number(process.env.CANVAS_DEMO_PORT || 4178);

createServer(async (request, response) => {
  const path = new URL(request.url, 'http://localhost').pathname;
  const entry = files.get(path);
  if (!entry) {
    response.writeHead(404).end('Not found');
    return;
  }
  try {
    const content = await readFile(join(root, entry[0]));
    response.writeHead(200, { 'Content-Type': entry[1], 'Cache-Control': 'no-store' });
    response.end(content);
  } catch {
    response.writeHead(500).end('Unable to load preview');
  }
}).listen(port, '127.0.0.1', () => {
  console.log(`Creative Canvas demo: http://127.0.0.1:${port}`);
});
