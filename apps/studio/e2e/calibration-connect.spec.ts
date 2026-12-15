// SPDX-License-Identifier: Apache-2.0
// PLAN 3.6 điểm 2 (UI mục 5): lúc kết nối, file trên máy trùng servo thì dùng luôn; không có file mà servo đã
// calibrate thì hỏi trước khi dùng bản trên servo; file lệch servo thì hỏi ghi file xuống hay calibrate lại;
// ghi khi tay đang giữ lực thì nhắc tắt lực trước.
import { expect, test, type Page } from '@playwright/test';
import { connectVirtual, expectNoSeriousA11y, goScreen, shot } from './helpers.ts';

const KEY = 'faibotic.calibration/robots/so101_follower/follower_a.json';

async function presetAndReconnect(page: Page, before?: (p: Page) => Promise<void>): Promise<void> {
  await connectVirtual(page, 'follower');
  const card = page.getByTestId('arm-follower');
  await card.getByRole('button', { name: 'Dùng calibration mẫu' }).click();
  await expect(card.getByTestId('arm-follower-status')).toContainText('Sẵn sàng');
  await expect.poll(() => page.evaluate((k) => localStorage.getItem(k), KEY)).not.toBeNull();
  await card.getByRole('button', { name: 'Ngắt kết nối' }).click();
  if (before) await before(page);
  await card.getByRole('button', { name: /^Kết nối/ }).click();
  await expect(card.getByRole('button', { name: 'Ngắt kết nối' })).toBeVisible();
}

test.use({ viewport: { width: 1280, height: 900 } });

test('file trùng servo: dùng luôn, không hỏi', async ({ page }) => {
  await presetAndReconnect(page);
  await expect(page.getByTestId('arm-follower-status')).toContainText('Sẵn sàng');
  await expect(page.getByTestId('cal-prompt-follower')).toHaveCount(0);
});

test('không có file: hỏi trước khi dùng bản trên servo, đồng ý thì lưu file', async ({ page }) => {
  await presetAndReconnect(page, (p) => p.evaluate((k) => localStorage.removeItem(k), KEY));
  const prompt = page.getByTestId('cal-prompt-follower');
  await expect(prompt).toContainText('Dùng calibration đang có trên servo?');
  await expect(page.getByTestId('arm-follower-status')).toContainText(
    'chưa có calibration đang dùng',
  );
  await expectNoSeriousA11y(page);
  await shot(page, 'cal-prompt-servo-only');
  await prompt.getByRole('button', { name: 'Dùng bản trên servo' }).click();
  await expect(page.getByTestId('arm-follower-status')).toContainText('Sẵn sàng');
  expect(await page.evaluate((k) => localStorage.getItem(k), KEY)).not.toBeNull();
});

test('file lệch servo, tay đang giữ lực: nhắc tắt lực rồi ghi file xuống', async ({ page }) => {
  await presetAndReconnect(page, (p) =>
    p.evaluate((k) => {
      const f = JSON.parse(localStorage.getItem(k)!) as Record<string, { homing_offset: number }>;
      f['elbow_flex']!.homing_offset += 7;
      localStorage.setItem(k, JSON.stringify(f));
    }, KEY),
  );
  const prompt = page.getByTestId('cal-prompt-follower');
  await expect(prompt).toContainText('khác với servo');
  // Bật torque ở màn Kiểm tra rồi quay lại.
  await goScreen(page, 'Kiểm tra');
  await page.getByRole('button', { name: /^Torque:/ }).click();
  await expect(page.getByRole('button', { name: 'Torque: Bật' })).toBeVisible();
  await goScreen(page, 'Thiết bị');
  await prompt.getByRole('button', { name: 'Ghi file xuống servo' }).click();
  await expect(prompt).toContainText('Tay đang giữ lực');
  await shot(page, 'cal-prompt-torque-on');
  await prompt.getByRole('button', { name: 'Tắt lực và ghi' }).click();
  await expect(page.getByTestId('arm-follower-status')).toContainText('Sẵn sàng');
  await expect(prompt).toHaveCount(0);
});

test('file lệch servo: chọn calibrate lại thì sang màn Calibrate', async ({ page }) => {
  await presetAndReconnect(page, (p) =>
    p.evaluate((k) => {
      const f = JSON.parse(localStorage.getItem(k)!) as Record<string, { range_max: number }>;
      f['gripper']!.range_max -= 3;
      localStorage.setItem(k, JSON.stringify(f));
    }, KEY),
  );
  await page
    .getByTestId('cal-prompt-follower')
    .getByRole('button', { name: 'Calibrate lại' })
    .click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Calibrate');
});
