// SPDX-License-Identifier: Apache-2.0
// Cấu hình Vite cho bài thử ONNX: `vite preview` với header bảo mật của Studio, không COOP/COEP;
// trang ghi kết quả qua `/__spike/save` vào `out/`.
import { mkdirSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { basename, join, resolve } from 'node:path';
import { defineConfig } from 'vite';
import { securityHeaders } from '../../../tooling/vite-security-headers.ts';

const here = import.meta.dirname;
const saveDir = process.env['SPIKE_OUT'] ?? join(here, 'out');

function saveEndpoint(req: IncomingMessage, res: ServerResponse): void {
  const name = basename(new URL(req.url ?? '', 'http://x').searchParams.get('name') ?? '');
  if (req.method !== 'POST' || !/^[\w.-]+$/.test(name)) {
    res.statusCode = 400;
    res.end();
    return;
  }
  const parts: Buffer[] = [];
  req.on('data', (c: Buffer) => parts.push(c));
  req.on('end', () => {
    mkdirSync(saveDir, { recursive: true });
    writeFileSync(join(saveDir, name), Buffer.concat(parts));
    res.statusCode = 204;
    res.end();
  });
}

export default defineConfig({
  root: here,
  logLevel: 'warn',
  build: { outDir: resolve(here, 'dist'), emptyOutDir: true, target: 'es2023', sourcemap: false },
  worker: { format: 'es' },
  preview: { port: 5182, strictPort: true, headers: securityHeaders() },
  plugins: [
    {
      name: 'spike-save',
      configurePreviewServer(server) {
        server.middlewares.use('/__spike/save', saveEndpoint);
      },
    },
  ],
});
