// SPDX-License-Identifier: Apache-2.0
// Một màn ném lỗi khi render (đầu dò chỉ có trong bản build runtime giả): vùng màn hiện câu lỗi tiếng Việt và nút
// Tải lại màn; thanh trên còn nguyên, nút Dừng khẩn và Shift+Esc vẫn dừng được.
import { expect, test } from '@playwright/test';
import { expectNoOverflow, expectNoSeriousA11y, shot } from '../helpers.ts';

const KEY = 'studio-e2e-throw';

for (const width of [1280, 390] as const) {
  for (const way of ['Shift+Esc', 'nút Dừng khẩn'] as const) {
    test(`${width}px: màn lỗi khi render, ${way} vẫn dừng khẩn`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await page.addInitScript((k) => sessionStorage.setItem(k, '1'), KEY);
      await page.goto('/teleop');
      const crashed = page.getByTestId('screen-crashed');
      await expect(crashed).toBeVisible();
      await expect(crashed).toHaveAttribute('role', 'alert');
      await expect(crashed).toContainText('Màn Teleop gặp lỗi khi hiển thị');
      await expect(page.getByRole('heading', { level: 1 })).toHaveText('Teleop');
      // Thanh trên còn: trạng thái phiên, nút Dừng khẩn.
      await expect(page.getByTestId('session-status')).toContainText('Rảnh');
      const estop = page.getByRole('button', { name: 'Dừng khẩn' });
      await expect(estop).toBeVisible();
      await expectNoSeriousA11y(page);
      await expectNoOverflow(page);
      await shot(page, `screen-crashed-${width}`);

      if (way === 'Shift+Esc') await page.keyboard.press('Shift+Escape');
      else await estop.click();
      await expect(page.getByTestId('session-status')).toContainText('Đã dừng khẩn');
      await expect(page.locator('#estop-note')).toBeEmpty();

      // Gỡ lỗi rồi Tải lại màn: màn Teleop hiện lại, không tải lại trang.
      await page.evaluate((k) => sessionStorage.removeItem(k), KEY);
      await crashed.getByRole('button', { name: 'Tải lại màn' }).click();
      await expect(page.getByTestId('screen-crashed')).toHaveCount(0);
      // Chưa có tay: màn Teleop thật (trạng thái rỗng) hiện lại dưới đúng tiêu đề.
      await expect(page.getByRole('heading', { level: 1 })).toHaveText('Teleop');
      await expect(page.locator('#empty-title')).toBeVisible();
      await expect(page.getByTestId('session-status')).toContainText('Đã dừng khẩn');
    });
  }
}
