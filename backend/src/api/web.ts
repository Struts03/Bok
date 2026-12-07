/** Serverar arbetsytan (web/) och pdf.js för att visa underlagen i webbläsaren. */
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';

const here = dirname(fileURLToPath(import.meta.url));
const WEB = join(here, '..', '..', 'web');
const PDFJS = join(dirname(createRequire(import.meta.url).resolve('pdfjs-dist/package.json')), 'build');

const FILES: Record<string, [string, string]> = {
  '/': [join(WEB, 'index.html'), 'text/html; charset=utf-8'],
  '/app.js': [join(WEB, 'app.js'), 'text/javascript; charset=utf-8'],
  '/app.css': [join(WEB, 'app.css'), 'text/css; charset=utf-8'],
  '/vendor/pdf.mjs': [join(PDFJS, 'pdf.min.mjs'), 'text/javascript; charset=utf-8'],
  '/vendor/pdf.worker.mjs': [join(PDFJS, 'pdf.worker.min.mjs'), 'text/javascript; charset=utf-8'],
};

export function registerWeb(app: FastifyInstance) {
  for (const [url, [file, type]] of Object.entries(FILES)) {
    app.get(url, async (_req, reply) => {
      reply.header('content-type', type).header('cache-control', 'no-cache');
      reply.header('content-security-policy', "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; worker-src 'self' blob:; frame-ancestors 'none'");
      reply.header('x-content-type-options', 'nosniff');
      return reply.send(await readFile(file));
    });
  }
}
