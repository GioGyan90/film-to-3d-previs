import { createServer } from 'node:http';
import { createReadStream, existsSync } from 'node:fs';
import { handleModelChat, studioOrigin } from './src/model-api-server.mjs';
const index = new URL('./dist/index.html', import.meta.url);
const port = Number(process.env.STUDIO_PORT ?? 4173);
if (!existsSync(index)) {
  console.error('运行 npm run build 生成 dist/index.html');
  process.exitCode = 1;
} else {
  createServer((request, response) => {
    const origin = studioOrigin(request);
    if (!origin) {
      response.writeHead(421);
      response.end();
      return;
    }
    const pathname = (request.url || '/').split('?')[0];
    if (pathname === '/api/model/chat') {
      void handleModelChat(request, response, origin);
      return;
    }
    const page = pathname === '/' ? 'index.html' : pathname.slice(1);
    const candidate = /^[a-z][a-z0-9-]*[.]html$/.test(page) ? new URL(page, index) : null;
    if (!candidate || !existsSync(candidate)) {
      response.writeHead(404);
      response.end();
      return;
    }
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    createReadStream(candidate).pipe(response);
  }).listen(port, '127.0.0.1', () => console.log('http://127.0.0.1:'+port+'/'));
}
