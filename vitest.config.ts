// SPDX-License-Identifier: Apache-2.0
// Mỗi gói workspace là một project Vitest; gói tự thêm vitest.config.ts nếu cần môi trường khác `node`.
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    projects: [
      'packages/*',
      'apps/*',
      'tools/spikes/*',
      {
        test: {
          name: 'train-job',
          root: './tools/train-job',
          include: ['**/*.test.ts'],
          environment: 'node',
        },
      },
      {
        test: {
          name: 'tooling',
          root: './tooling',
          include: ['test/**/*.test.ts'],
          environment: 'node',
          // Test tooling gọi git, gitleaks, sh bằng spawnSync: nhanh khi máy rảnh (gitleaks T0.3 ~0,2 s) nhưng
          // vượt 5 s mặc định khi chạy cùng test mô phỏng nặng trên máy tải cao (đo: 6,2 s, load ~30).
          testTimeout: 60_000,
        },
      },
    ],
    // Gói mới dựng chưa có test; mỗi gói phải có ít nhất một test khi lane nhận gói.
    passWithNoTests: true,
  },
});
