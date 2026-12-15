// SPDX-License-Identifier: Apache-2.0
// Cấu hình Vite cho bài thử COOP/COEP: phục vụ bằng `vite preview` với header bảo mật của Studio
// (tooling/security-headers.json) và KHÔNG có COOP/COEP; đo kích thước tải sau build; nhận kết quả từ trang.
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { basename, join, relative, resolve } from 'node:path';
import { brotliCompressSync, constants, gzipSync } from 'node:zlib';
import { defineConfig, type Plugin } from 'vite';
import { securityHeaders } from '../../../tooling/vite-security-headers.ts';

const here = import.meta.dirname;
const outDir = resolve(here, 'dist');
const saveDir = process.env['SPIKE_OUT'] ?? join(outDir, '_out');

const SECURITY_HEADERS = securityHeaders();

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

/** Ghi kích thước từng file sau build (gồm cả file của worker): thô, gzip -9, brotli 11. */
function measureSizes(): Plugin {
  return {
    name: 'spike-measure-sizes',
    apply: 'build',
    closeBundle() {
      const rows = readdirSync(outDir, { recursive: true, withFileTypes: true })
        .filter((d) => d.isFile() && !join(d.parentPath, d.name).startsWith(saveDir))
        .map((d) => {
          const buf = readFileSync(join(d.parentPath, d.name));
          return {
            file: relative(outDir, join(d.parentPath, d.name)),
            raw: buf.byteLength,
            gzip: gzipSync(buf, { level: 9 }).byteLength,
            brotli: brotliCompressSync(buf, {
              params: { [constants.BROTLI_PARAM_QUALITY]: 11 },
            }).byteLength,
          };
        })
        .sort((a, b) => b.raw - a.raw);
      mkdirSync(saveDir, { recursive: true });
      writeFileSync(join(saveDir, 'sizes.json'), `${JSON.stringify(rows, null, 2)}\n`);
    },
  };
}

export default defineConfig({
  root: here,
  logLevel: 'warn',
  build: { outDir, emptyOutDir: true, target: 'es2023', sourcemap: false },
  worker: { format: 'es' },
  preview: { port: 5180, strictPort: true, headers: SECURITY_HEADERS },
  plugins: [
    measureSizes(),
    {
      name: 'spike-save',
      configurePreviewServer(server) {
        server.middlewares.use('/__spike/save', saveEndpoint);
      },
    },
  ],
});
