// SPDX-License-Identifier: Apache-2.0
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';
// WP-004: header bảo mật (CSP, Permissions-Policy) lấy từ tooling/security-headers.json.
import { viteSecurityHeaders } from '../../tooling/vite-security-headers.ts';
// Platform bản dùng thử (`PLATFORM_APP=1`): base /platform/app/, robot ảo, không gọi ra ngoài origin.
import { platformApp, platformAppEnabled, platformAppHeaders } from '../../tooling/platform-app.ts';
import { chunkName } from './src/build/chunks.ts';

// Chunk tên cố định cho nhóm ngân sách `hub-lib` (tooling/bundle-budget.json). Rolldown: `codeSplitting.groups`
// thay cho `manualChunks` (đã bỏ); cùng cho bundle chính và worker, vì chưa chốt bên nào nhập hub.
// Chunk sinh ra từ khi màn Dataset tải lên Hub (nạp lười). Không gom phụ thuộc theo: mặc định Rolldown kéo cả
// hàm preload của Vite (phụ thuộc của mọi `import()` trong `@huggingface/hub`) vào hub-lib, làm phần tải ban đầu
// phải nạp sẵn hub-lib.
const output = {
  codeSplitting: { groups: [{ name: chunkName, includeDependenciesRecursively: false }] },
};

// Bản build runtime giả (e2e/fake): control-client tạo control.worker giả thay bản thật. Thay bằng alias để bản
// thường không mang file control.worker giả (Vite dựng mọi `new Worker(new URL(...))` viết thẳng trong mã).
const fakeRuntime = process.env['VITE_STUDIO_RUNTIME'] === 'fake';
const controlSpawn = fakeRuntime
  ? [
      {
        find: /^\.\/control-spawn\.ts$/,
        replacement: fileURLToPath(new URL('./src/runtime/fake/control-spawn.ts', import.meta.url)),
      },
    ]
  : [];

const trial = platformAppEnabled(process.env);

export default defineConfig({
  plugins: [
    react(),
    viteSecurityHeaders(trial ? { headers: platformAppHeaders() } : {}),
    ...(trial ? [platformApp()] : []),
  ],
  resolve: {
    alias: [
      ...controlSpawn,
      // Lưới SO-101 chỉ có một bản, ở @faibotic/sim (gói chỉ xuất `.` nên Vite trỏ thẳng vào thư mục assets; tài sản tĩnh, không phải mã).
      {
        find: 'sim-assets/',
        replacement: fileURLToPath(new URL('../../packages/sim/assets/', import.meta.url)),
      },
    ],
  },
  build: {
    target: 'es2023',
    // Phông nhỏ vẫn để thành tệp riêng: CSP không cho `data:` trong font-src.
    assetsInlineLimit: 0,
    reportCompressedSize: true,
    // Chunk lớn nhất là cảnh 3D (three), chỉ nạp lười ở màn Teleop; ngân sách thật do tooling/bundle-budget kiểm.
    chunkSizeWarningLimit: 800,
    rolldownOptions: { output },
  },
  worker: { format: 'es', rolldownOptions: { output } },
  preview: { port: Number(process.env['STUDIO_PORT'] ?? 4173), strictPort: true },
});
