// SPDX-License-Identifier: Apache-2.0
// E2E Studio trên bản build (`vite preview`). Trình duyệt: biến E2E_BROWSERS, ví dụ `chrome,msedge`.
// Mặc định Chrome hệ thống; máy không có Chrome (máy ảo, CI tối giản) tự dùng Chromium của Playwright
// (`playwright install chromium`). Đặt E2E_BROWSERS để chọn tay.
import { existsSync } from 'node:fs';
import { defineConfig, devices } from '@playwright/test';

const SYSTEM_CHROME = [
  '/opt/google/chrome/chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/Applications/Google Chrome.app',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
];
const defaultBrowser = SYSTEM_CHROME.some((p) => existsSync(p)) ? 'chrome' : 'chromium';

const port = Number(process.env['STUDIO_PORT'] ?? 4173);
// E2E_FAKE=1: chạy e2e/fake/ trên bản build runtime giả (`VITE_STUDIO_RUNTIME=fake`, đặt trong node_modules/.e2e-fake-dist để git, lint và ngân sách bundle bỏ qua), cho phần
// chưa có trong runtime thật (C5 rollout trước khi lane act gộp). Mặc định: e2e/ trên bản build thường.
const fake = process.env['E2E_FAKE'] === '1';
// E2E_PLATFORM=1: e2e/platform/ trên Platform bản dùng thử (`PLATFORM_APP=1`, base /platform/app/), bản build ở
// node_modules/.platform-app-dist (tooling/platform-app.sh dựng). Trang mở bằng đường dẫn tương đối với base.
const platform = process.env['E2E_PLATFORM'] === '1';
const outDir = platform
  ? 'node_modules/.platform-app-dist'
  : fake
    ? 'node_modules/.e2e-fake-dist'
    : null;
const channels = (process.env['E2E_BROWSERS'] ?? defaultBrowser)
  .split(',')
  .map((s) => s.trim())
  .filter((s) => s.length > 0);

export default defineConfig({
  testDir: platform ? './e2e/platform' : fake ? './e2e/fake' : './e2e',
  testIgnore: fake || platform ? [] : ['fake/**', 'platform/**'],
  fullyParallel: true,
  // Máy dev chạy nhiều phiên song song: giới hạn số Chrome cùng lúc (đặt E2E_WORKERS để đổi).
  ...(process.env['CI'] ? {} : { workers: process.env['E2E_WORKERS'] ?? 2 }),
  forbidOnly: Boolean(process.env['CI']),
  retries: process.env['CI'] ? 1 : 0,
  reporter: process.env['CI'] ? [['list'], ['html', { open: 'never' }]] : 'list',
  use: {
    baseURL: `http://localhost:${port}${platform ? '/platform/app/' : ''}`,
    locale: 'vi-VN',
    trace: 'retain-on-failure',
  },
  projects: channels.map((channel) => ({
    name: channel,
    use: {
      ...devices['Desktop Chrome'],
      channel,
      // Camera giả của Chrome cho T2.5: không cần webcam, không hỏi quyền. WebGPU: Chrome trên Linux chưa bật mặc
      // định, máy CI không có GPU; cờ này cho adapter phần mềm để policy.worker chạy ORT WebGPU trong e2e rollout.
      launchOptions: {
        args: [
          '--use-fake-device-for-media-stream',
          '--use-fake-ui-for-media-stream',
          '--enable-unsafe-webgpu',
        ],
      },
    },
  })),
  webServer: {
    command: `${platform ? 'PLATFORM_APP=1 ' : ''}pnpm exec vite preview --port ${port} --strictPort${outDir !== null ? ` --outDir ${outDir}` : ''}`,
    url: `http://localhost:${port}${platform ? '/platform/app/' : ''}`,
    // Không dùng lại máy chủ có sẵn: worktree khác có thể đang phục vụ bản build khác ở cùng cổng.
    reuseExistingServer: false,
    timeout: 30_000,
  },
});
