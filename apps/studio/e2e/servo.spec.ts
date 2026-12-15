// SPDX-License-Identifier: Apache-2.0
// Phần ui của WP-210 trên runtime thật với robot ảo: băng cảnh báo `runtime.servo` theo PLAN 3.9 mục 1c.
// Bản chụp nhiệt lúc vào phiên (bị từ chối thì lỗi `bus.overheat` là thông báo chính, băng giữ tới lần thử
// sau), theo dõi trong vòng (leader quá nhiệt chỉ cảnh báo, tắt bit thì băng mất; follower 1 s thì fault và
// băng trong vòng mất). TUI.1 ở 1280/1024/390 px sáng/tối; TUI.2: băng không chiếm focus, Dừng khẩn tới được
// bằng bàn phím. Lỗi giả `overheat` đặt ở servo 3 (`elbow_flex`), nhiệt 80 °C.
import { expect, test, type Page } from '@playwright/test';
import {
  connectVirtual,
  expectNoOverflow,
  expectNoSeriousA11y,
  goScreen,
  shot,
  watchConsole,
} from './helpers.ts';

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

async function simFault(page: Page, role: 'leader' | 'follower', fault: string): Promise<void> {
  await goScreen(page, 'Kiểm tra');
  await page
    .getByRole('radio', { name: role === 'leader' ? 'Tay leader' : 'Tay follower' })
    .check();
  await page.getByLabel('Giả lập lỗi (robot ảo)').selectOption(fault);
}

async function startTeleop(page: Page): Promise<void> {
  await goScreen(page, 'Teleop');
  await page.getByRole('button', { name: 'Bắt đầu teleop' }).click();
}

test.describe('băng cảnh báo servo trên robot ảo', () => {
  test.use({ viewport: { width: 1280, height: 900 } });

  test('vào phiên khi follower quá nhiệt: từ chối, bản chụp giữ tới lần thử sau', async ({
    page,
  }) => {
    const errors = watchConsole(page);
    await ready(page);
    await simFault(page, 'follower', 'overheat');
    await startTeleop(page);
    const main = page.getByRole('alert').filter({ hasText: 'Servo quá nóng, chưa vào phiên' });
    await expect(main).toBeVisible();
    await expect(main).toContainText('bus.overheat');
    const entry = page.getByTestId('servo-entry');
    await expect(entry).toContainText('Tay follower, servo elbow_flex: 80 °C');
    await expect(page.getByTestId('session-status')).not.toContainText('Đang teleop');
    await shot(page, 'servo-tu-choi-vao-phien');

    await simFault(page, 'follower', 'none');
    await expect(page.getByTestId('servo-entry')).toBeVisible();
    await startTeleop(page);
    await expect(page.getByTestId('session-status')).toContainText('Đang teleop');
    await expect(page.getByTestId('servo-entry')).toHaveCount(0);
    expect(errors).toEqual([]);
  });

  test('trong vòng: leader quá nhiệt chỉ cảnh báo rồi tắt; follower kéo dài thì fault', async ({
    page,
  }) => {
    await ready(page);
    await startTeleop(page);
    await expect(page.getByTestId('session-status')).toContainText('Đang teleop');

    await simFault(page, 'leader', 'overheat');
    const loop = page.getByTestId('servo-loop');
    await expect(loop).toContainText('Tay leader, servo elbow_flex đang báo quá nhiệt');
    await expect(page.getByTestId('session-status')).toContainText('Đang teleop');
    await shot(page, 'servo-trong-vong-leader');
    await page.getByLabel('Giả lập lỗi (robot ảo)').selectOption('none');
    await expect(loop).toHaveCount(0);

    await page.getByRole('radio', { name: 'Tay follower' }).check();
    await page.getByLabel('Giả lập lỗi (robot ảo)').selectOption('low_voltage');
    await expect(loop).toContainText('Tay follower, servo elbow_flex báo điện áp nguồn thấp');
    await page.getByLabel('Giả lập lỗi (robot ảo)').selectOption('overheat');
    await expect(page.getByTestId('session-status')).toContainText('Có lỗi', { timeout: 5000 });
    await expect(page.getByRole('alert').filter({ hasText: 'Servo quá nhiệt' })).toBeVisible();
    await expect(loop).toHaveCount(0);
  });
});

for (const width of [1280, 1024, 390] as const) {
  for (const scheme of ['light', 'dark'] as const) {
    test(`băng cảnh báo servo TUI.1 ${width}px ${scheme === 'light' ? 'sáng' : 'tối'}`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 900 });
      await page.emulateMedia({ colorScheme: scheme });
      await ready(page);
      await startTeleop(page);
      await expect(page.getByTestId('session-status')).toContainText('Đang teleop');
      await simFault(page, 'leader', 'overheat');
      await expect(page.getByTestId('servo-loop')).toBeVisible();
      await expectNoSeriousA11y(page);
      await expectNoOverflow(page);
      await shot(page, `servo-trong-vong-${width}-${scheme}`);
    });
  }
}

test('TUI.2 băng cảnh báo không chiếm focus; Dừng khẩn tới được bằng Tab', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await ready(page);
  await startTeleop(page);
  await expect(page.getByTestId('session-status')).toContainText('Đang teleop');
  await simFault(page, 'leader', 'overheat');
  const loop = page.getByTestId('servo-loop');
  await expect(loop).toBeVisible();
  await expect(loop.locator('button, a, [tabindex]')).toHaveCount(0);
  await page.locator('body').focus();
  const estop = page.getByRole('button', { name: 'Dừng khẩn' });
  for (let i = 0; i < 30; i++) {
    if (await estop.evaluate((e) => e === document.activeElement)) break;
    await page.keyboard.press('Tab');
  }
  await expect(estop).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('session-status')).toContainText('Đã dừng khẩn');
  // Rời vòng: băng trong vòng mất theo (PLAN 3.9 mục 1c).
  await expect(loop).toHaveCount(0);
});
