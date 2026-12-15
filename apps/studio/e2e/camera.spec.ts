// SPDX-License-Identifier: Apache-2.0
// WP-204 / T2.5: hai camera (camera giả của Chrome qua getUserMedia + camera ảo của sim) xem trước liên
// tục; số VideoFrame mở luôn ≤ 4; heap JS của trang không tăng quá 10%. Mặc định chạy 20 giây; chạy đủ
// 30 phút của T2.5 bằng `E2E_T25_SECONDS=1800`.
import { expect, test, type Page } from '@playwright/test';
import { expectNoOverflow, expectNoSeriousA11y, goScreen, shot, watchConsole } from './helpers.ts';

const SECONDS = Number(process.env['E2E_T25_SECONDS'] ?? 20);

async function openFrames(page: Page): Promise<{ open: number; max: number }> {
  const el = page.getByTestId('camera-open-frames');
  return {
    open: Number(await el.getAttribute('data-open')),
    max: Number(await el.getAttribute('data-max')),
  };
}

async function addCamera(page: Page, name: string, source: string): Promise<void> {
  await page.getByRole('combobox', { name: 'Tên', exact: true }).selectOption(name);
  await page.getByRole('combobox', { name: 'Nguồn camera' }).selectOption(source);
  await page.getByRole('button', { name: 'Thêm camera' }).click();
  await expect(page.getByTestId(`camera-${name}`)).toBeVisible();
  await expect(page.getByTestId(`camera-${name}-fps`)).toContainText(/[12]\d fps|30 fps/, {
    timeout: 10_000,
  });
}

test.describe('camera (T2.5)', () => {
  test.use({ viewport: { width: 1280, height: 900 } });
  test.setTimeout((SECONDS + 60) * 1000);

  test(`2 camera ${SECONDS} s: VideoFrame mở ≤ 4, heap không tăng quá 10%`, async ({ page }) => {
    const errors = watchConsole(page);
    await page.goto('/thiet-bi');
    await addCamera(page, 'up', 'usb');
    await addCamera(page, 'side', 'fake');
    await shot(page, 'camera-2-nguon');

    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Performance.enable');
    const heap = async () => {
      await cdp.send('HeapProfiler.collectGarbage');
      const { metrics } = await cdp.send('Performance.getMetrics');
      return metrics.find((m) => m.name === 'JSHeapUsedSize')?.value ?? 0;
    };
    // Làm nóng: để JIT, phông, worker ổn định trước khi lấy mốc.
    await page.waitForTimeout(3000);
    const h0 = await heap();
    const t0 = Date.now();
    let worst = 0;
    while (Date.now() - t0 < SECONDS * 1000) {
      await page.waitForTimeout(1000);
      const f = await openFrames(page);
      worst = Math.max(worst, f.open);
      expect(f.open, 'VideoFrame đang mở').toBeLessThanOrEqual(4);
    }
    const f = await openFrames(page);
    expect(f.max, 'VideoFrame mở lớn nhất từng thấy').toBeLessThanOrEqual(4);
    const h1 = await heap();
    const note = `${SECONDS}s, heap ${(h0 / 1e6).toFixed(1)}→${(h1 / 1e6).toFixed(1)} MB, VideoFrame mở tối đa ${f.max}`;
    test.info().annotations.push({ type: 'T2.5', description: note });
    console.log(`T2.5: ${note}`);
    expect(h1, 'heap JS').toBeLessThanOrEqual(h0 * 1.1);

    // Đổi màn rồi quay lại: camera vẫn chạy, xem trước gắn lại canvas mới.
    await goScreen(page, 'Kiểm tra');
    await goScreen(page, 'Thiết bị');
    await expect(page.getByTestId('camera-up-fps')).toContainText('fps');

    await page.getByRole('button', { name: 'Gỡ camera up' }).click();
    await page.getByRole('button', { name: 'Gỡ camera side' }).click();
    await expect.poll(async () => (await openFrames(page)).open, { timeout: 5000 }).toBe(0);
    expect(errors).toEqual([]);
  });

  test('tối đa 3 camera; hết chỗ thì ẩn ô thêm', async ({ page }) => {
    await page.goto('/thiet-bi');
    await addCamera(page, 'up', 'fake');
    await addCamera(page, 'side', 'fake');
    await addCamera(page, 'wrist', 'usb');
    await expect(page.getByRole('button', { name: 'Thêm camera' })).toBeHidden();
  });
});

for (const scheme of ['light', 'dark'] as const) {
  for (const width of [1280, 1024, 390] as const) {
    test(`camera TUI.1 ${width}px ${scheme}`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await page.emulateMedia({ colorScheme: scheme });
      await page.goto('/thiet-bi');
      await addCamera(page, 'up', 'fake');
      await expectNoSeriousA11y(page);
      await expectNoOverflow(page);
    });
  }
}
