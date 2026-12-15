// SPDX-License-Identifier: Apache-2.0
// control.worker không tải được: chip "Bộ điều khiển lỗi" và băng báo có nút Thử lại đứng yên (không tự khởi động
// lại rồi kẹt ở "Đang khởi động"). Thử lại khi worker tải được thì về Rảnh.
import { expect, test } from '@playwright/test';
import { expectNoSeriousA11y, shot } from './helpers.ts';

const WORKER = /control\.worker[^/]*\.js(\?|$)/;

for (const width of [1280, 390] as const) {
  test(`${width}px: worker lỗi giữ trạng thái lỗi tới khi bấm Thử lại`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    let block = true;
    let loads = 0;
    await page.context().route(WORKER, (r) => {
      loads++;
      return block ? r.abort() : r.continue();
    });
    await page.goto('/thiet-bi');
    const chip = page.getByTestId('session-status');
    await expect(chip).toContainText('Bộ điều khiển lỗi', { timeout: 15_000 });
    const banner = page.getByTestId('worker-failed');
    await expect(banner).toBeVisible();
    await expect(banner).toHaveAttribute('role', 'alert');
    await expect(banner).toContainText('Bộ điều khiển không khởi động được');
    // Không tự khởi động lại: chip giữ nguyên, không ghi thêm lần tải worker nào.
    const before = loads;
    const seen = await page.evaluate(
      () =>
        new Promise<string[]>((resolve) => {
          const el = document.querySelector('[data-testid="session-status"]')!;
          const out = [el.textContent ?? ''];
          const mo = new MutationObserver(() => out.push(el.textContent ?? ''));
          mo.observe(el, { subtree: true, childList: true, characterData: true });
          setTimeout(() => {
            mo.disconnect();
            resolve(out);
          }, 2000);
        }),
    );
    expect(seen.every((t) => t.includes('Bộ điều khiển lỗi'))).toBe(true);
    expect(loads).toBe(before);
    await expectNoSeriousA11y(page);
    await shot(page, `worker-failed-${width}`);

    block = false;
    await banner.getByRole('button', { name: 'Thử lại' }).click();
    await expect(chip).toContainText('Rảnh', { timeout: 15_000 });
    await expect(page.getByTestId('worker-failed')).toHaveCount(0);
  });
}
