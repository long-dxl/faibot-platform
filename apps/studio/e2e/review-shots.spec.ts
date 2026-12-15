// SPDX-License-Identifier: Apache-2.0
// Ảnh duyệt giao diện: 1280×800, sáng và tối, cho các màn chính trên robot ảo. Chỉ chạy khi đặt E2E_REVIEW
// (thư mục ghi ảnh, ngoài git) và E2E_REVIEW_TAG (hậu tố tên ảnh, ví dụ `sau`).
import { expect, test, type Page } from '@playwright/test';
import { connectVirtual, goScreen } from './helpers.ts';

const dir = process.env['E2E_REVIEW'];
const tag = process.env['E2E_REVIEW_TAG'] ?? 'sau';

const SHOTS = [
  { name: 'thiet-bi', title: 'Thiết bị' },
  { name: 'teleop', title: 'Teleop' },
  { name: 'ghi-du-lieu', title: 'Ghi dữ liệu' },
  { name: 'chay', title: 'Chạy' },
] as const;

async function ready(page: Page): Promise<void> {
  await connectVirtual(page, 'leader');
  await page
    .getByTestId('arm-follower')
    .getByRole('button', { name: /^Kết nối/ })
    .click();
  for (const role of ['leader', 'follower']) {
    await page
      .getByTestId(`arm-${role}`)
      .getByRole('button', { name: 'Dùng calibration mẫu' })
      .click();
    await expect(page.getByTestId(`arm-${role}-status`)).toContainText('Sẵn sàng');
  }
}

test.describe('ảnh duyệt giao diện', () => {
  test.skip(!dir, 'chỉ chạy khi đặt E2E_REVIEW');
  test.use({ viewport: { width: 1280, height: 800 } });

  for (const scheme of ['light', 'dark'] as const) {
    test(`các màn chính, ${scheme}`, async ({ page }) => {
      test.setTimeout(120_000);
      await page.addInitScript((s) => {
        window.localStorage.setItem('faibotic.studio.theme', s);
      }, scheme);
      await page.emulateMedia({ colorScheme: scheme });
      await ready(page);
      const suffix = scheme === 'light' ? 'sang' : 'toi';
      for (const s of SHOTS) {
        await goScreen(page, s.title);
        await page.waitForTimeout(s.name === 'teleop' || s.name === 'chay' ? 2500 : 600);
        await page.screenshot({ path: `${dir}/${s.name}-${tag}-${suffix}.png` });
      }
    });
  }
});
