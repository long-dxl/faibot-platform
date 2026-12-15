// SPDX-License-Identifier: Apache-2.0
// WP-505 rollout trên twin, dùng chung cho runtime thật (`e2e/rollout.spec.ts`: policy.worker chạy ORT WebGPU thật
// trên model tí hon, ảnh từ camera.worker qua cổng camera) và runtime giả (`e2e/fake/rollout.spec.ts`, C5 rollout
// bản giả). Hugging Face giả: tải model tí hon, nạp policy qua `loadPolicy` (đủ pha), chạy `startRollout`, hàng
// đợi action không cạn, dừng, chạy lại rồi dừng khẩn bằng Shift+Esc. TUI.1 khi đang chạy; TUI.2 bằng bàn phím.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import { installFakeHf, pinModel } from './fake-hf.ts';
import {
  connectVirtual,
  expectNoOverflow,
  expectNoSeriousA11y,
  goScreen,
  shot,
  watchConsole,
} from './helpers.ts';

const TINY = join(dirname(fileURLToPath(import.meta.url)), '../../../tools/export-onnx/tiny');
const SHA = 'f'.repeat(40);
const REPO = 'lab-robot/act-tiny';

/** Follower ảo có calibration mẫu, hai camera ảo đúng tên policy cần, đang ở màn Chạy với model đã tải. */
async function ready(page: Page): Promise<void> {
  const hf = await installFakeHf(page);
  pinModel(hf, REPO, SHA, {
    'model.policy.json': readFileSync(join(TINY, 'tiny-act.policy.json')),
    'model.onnx': readFileSync(join(TINY, 'tiny-act.onnx')),
  });
  await connectVirtual(page, 'follower');
  const card = page.getByTestId('arm-follower');
  await card.getByRole('button', { name: 'Dùng calibration mẫu' }).click();
  await expect(page.getByTestId('arm-follower-status')).toContainText('Sẵn sàng');
  for (const name of ['front', 'wrist']) {
    await page.getByRole('combobox', { name: 'Tên', exact: true }).selectOption(name);
    await page.getByRole('combobox', { name: 'Nguồn camera' }).selectOption('fake');
    await page.getByRole('button', { name: 'Thêm camera' }).click();
    await expect(page.getByTestId(`camera-${name}`)).toBeVisible();
  }
  await goScreen(page, 'Chạy');
  await page.getByLabel('Repo model trên Hugging Face').fill(REPO);
  await page.getByRole('button', { name: 'Tải model' }).click();
  await expect(page.getByTestId('run-model-phase')).toHaveAttribute('data-phase', 'ready');
}

async function loadPolicy(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Nạp policy' }).click();
  await expect(page.getByTestId('run-policy-phase')).toHaveAttribute('data-phase', 'ready');
}

/** Đăng ký các ca rollout; `label` là tên runtime trong tên test. */
export function rolloutTests(label: string): void {
  test.describe(`rollout trên twin (${label})`, () => {
    test.use({ viewport: { width: 1280, height: 900 } });

    test('nạp policy, chạy, hàng đợi không cạn, dừng; chạy lại rồi dừng khẩn bằng bàn phím', async ({
      page,
    }) => {
      const errors = watchConsole(page);
      await ready(page);
      // Camera ảo 320×240, policy train 640×480: chỉ cảnh báo đổi cỡ, không chặn.
      await expect(page.getByTestId('run-compat')).toContainText('sẽ được đổi cỡ');
      await expect(page.getByTestId('run-compat')).not.toContainText('Chưa chạy được');
      const start = page.getByRole('button', { name: 'Bắt đầu chạy' });
      await expect(start).toBeDisabled();
      await expect(page.getByTestId('run-blocked')).toContainText('Nạp policy');
      // Xem trước camera ở phòng chạy chỉ khi chưa nạp policy: nạp rồi thì camera dành cho policy.
      await expect(page.getByTestId('sim-cam').locator('canvas')).toBeVisible();
      await loadPolicy(page);
      await expect(page.getByTestId('sim-cam-paused')).toBeVisible();
      await expect(page.getByTestId('sim-cam').locator('canvas')).toHaveCount(0);
      await expect(start).toBeEnabled();

      await start.click();
      await expect(page.getByTestId('session-status')).toContainText('Đang chạy policy');
      await expect(page.getByTestId('run-policy-phase')).toHaveText('Đang chạy policy');
      await expect
        .poll(async () =>
          Number((await page.getByTestId('run-queue-min').textContent())?.split(' ')[0]),
        )
        .toBeGreaterThanOrEqual(1);
      await expect(page.getByTestId('run-starved')).toHaveText('0');
      await shot(page, 'chay-dang-chay');

      await page.getByRole('button', { name: 'Dừng', exact: true }).click();
      await expect(page.getByTestId('session-status')).toContainText('Rảnh');

      await start.click();
      await expect(page.getByTestId('session-status')).toContainText('Đang chạy policy');
      await page.getByLabel('Repo model trên Hugging Face').focus();
      await page.keyboard.press('Shift+Escape');
      await expect(page.getByTestId('session-status')).toContainText('Đã dừng khẩn');
      await expect(page.getByTestId('run-policy-phase')).toHaveText('Policy sẵn sàng');
      expect(errors).toEqual([]);
    });

    test('Shift+Esc đúng lúc đang nạp policy: dừng khẩn ngay, không chạy được tới khi đặt lại', async ({
      page,
    }) => {
      const errors = watchConsole(page);
      await ready(page);
      await page.getByRole('button', { name: 'Nạp policy' }).click();
      // Không chờ nạp xong: estop không chờ policy hay camera (PLAN 3.12 mục 1).
      await page.keyboard.press('Shift+Escape');
      await expect(page.getByTestId('session-status')).toContainText('Đã dừng khẩn');
      await expect(page.getByRole('button', { name: 'Bắt đầu chạy' })).toBeDisabled();
      // Lần nạp tự kết thúc (xong hoặc lỗi), không treo ở pha nạp.
      await expect
        .poll(() => page.getByTestId('run-policy-phase').getAttribute('data-phase'), {
          timeout: 30_000,
        })
        .toMatch(/^(ready|failed|empty)$/);
      await page.getByRole('button', { name: 'Đặt lại' }).click();
      await expect(page.getByTestId('session-status')).toContainText('Rảnh');
      expect(errors).toEqual([]);
    });

    test('TUI.2: nạp và chạy bằng bàn phím', async ({ page }) => {
      await ready(page);
      await page.getByRole('button', { name: 'Nạp policy' }).focus();
      await page.keyboard.press('Enter');
      await expect(page.getByTestId('run-policy-phase')).toHaveAttribute('data-phase', 'ready');
      await page.getByRole('button', { name: 'Bắt đầu chạy' }).focus();
      await page.keyboard.press('Enter');
      await expect(page.getByTestId('session-status')).toContainText('Đang chạy policy');
      const stop = page.getByRole('button', { name: 'Dừng', exact: true });
      await stop.focus();
      await page.keyboard.press('Enter');
      await expect(page.getByTestId('session-status')).toContainText('Rảnh');
    });
  });

  for (const width of [1280, 1024, 390] as const) {
    for (const scheme of ['light', 'dark'] as const) {
      test(`chạy TUI.1 khi đang rollout ${width}px ${scheme === 'light' ? 'sáng' : 'tối'}`, async ({
        page,
      }) => {
        await page.setViewportSize({ width, height: 900 });
        await page.emulateMedia({ colorScheme: scheme });
        await ready(page);
        await loadPolicy(page);
        await page.getByRole('button', { name: 'Bắt đầu chạy' }).click();
        await expect(page.getByTestId('session-status')).toContainText('Đang chạy policy');
        await expectNoSeriousA11y(page);
        await expectNoOverflow(page);
        await shot(page, `chay-rollout-${width}-${scheme}`);
        await page.keyboard.press('Shift+Escape');
        await expect(page.getByTestId('session-status')).toContainText('Đã dừng khẩn');
      });
    }
  }
}
