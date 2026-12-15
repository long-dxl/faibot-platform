// SPDX-License-Identifier: Apache-2.0
// PLAN 3.6 (UI mục 4), runtime "Tay chưa xác nhận tắt bị ngắt": dừng khẩn chưa trọn, rồi ngắt tay chưa xác nhận.
// `reset` giữ `fault`, `runtime.estop_incomplete` có `detail.disconnected`; băng báo hiện câu hướng dẫn rút nguồn
// tay đó hoặc cắm lại rồi Đặt lại, trong vùng role=alert duy nhất. Cắm lại tay (đường khẩn xác nhận tắt) rồi
// Đặt lại thì về Rảnh. Runtime thật với robot ảo, 1280 và 390 px.
import { expect, test, type Page } from '@playwright/test';
import {
  connectVirtual,
  expectNoOverflow,
  expectNoSeriousA11y,
  goScreen,
  shot,
} from './helpers.ts';

const NOTE =
  'Tay follower đã ngắt kết nối khi chưa xác nhận tắt lực giữ, servo có thể vẫn đang giữ lực. Rút nguồn điện của tay đó, hoặc cắm lại tay đó rồi bấm Đặt lại để xác nhận tắt.';

async function teleop(page: Page): Promise<void> {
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
  await goScreen(page, 'Teleop');
  await page.getByRole('button', { name: 'Bắt đầu teleop' }).click();
  await expect(page.getByTestId('session-status')).toContainText('Đang teleop');
}

for (const width of [1280, 390] as const) {
  test(`${width}px: tay chưa xác nhận tắt bị ngắt, Đặt lại giữ cảnh báo và hướng dẫn tay đó`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 900 });
    await teleop(page);
    // Rút USB ảo của follower giữa teleop, rồi dừng khẩn: follower không xác nhận được tắt torque.
    await goScreen(page, 'Kiểm tra');
    await page.getByRole('radio', { name: 'Tay follower' }).check();
    await page.getByLabel('Giả lập lỗi (robot ảo)').selectOption('disconnect');
    await expect(page.getByTestId('session-status')).toContainText('Có lỗi');
    await page.keyboard.press('Shift+Escape');
    const alert = page.getByTestId('estop-incomplete');
    await expect(alert).toBeVisible();
    await expect(page.getByTestId('estop-incomplete-disconnected')).toHaveCount(0);

    // Ngắt tay follower khỏi Studio (cổng đã mất). Đặt lại: runtime vẫn giữ fault, báo tay đã ngắt.
    await page.getByLabel('Giả lập lỗi (robot ảo)').selectOption('none');
    await goScreen(page, 'Thiết bị');
    const card = page.getByTestId('arm-follower');
    await card.getByRole('button', { name: 'Ngắt kết nối' }).click();
    await expect(card.getByRole('button', { name: /^Kết nối/ })).toBeVisible();
    await alert.getByRole('button', { name: 'Đã ngắt nguồn, đặt lại' }).click();
    const note = page.getByTestId('estop-incomplete-disconnected');
    await expect(note).toHaveText(NOTE);
    await expect(page.getByTestId('session-status')).toContainText('Chưa tắt được lực giữ');
    await expect(page.getByText('Đã dừng khẩn')).toHaveCount(0);
    // Câu nằm trong đúng một vùng alert (không lồng alert), được đọc một lần.
    await expect(page.getByRole('alert').filter({ hasText: NOTE })).toHaveCount(1);
    await expect(alert).toHaveAttribute('role', 'alert');
    await expect(note.locator('[role]')).toHaveCount(0);
    await expect(page.getByTestId('estop-incomplete-arms')).toContainText('Tay follower');

    // Đặt lại lần nữa khi tay vẫn ngắt: vẫn fault, câu không nhân đôi.
    await alert.getByRole('button', { name: 'Đặt lại', exact: true }).click();
    await expect(alert).toContainText('Đặt lại chưa được');
    await expect(page.getByRole('alert').filter({ hasText: NOTE })).toHaveCount(1);
    await expect(page.getByText(NOTE)).toHaveCount(1);
    await expectNoSeriousA11y(page);
    await expectNoOverflow(page);
    await shot(page, `estop-disconnected-${width}`);

    // Cắm lại tay: runtime gọi đường khẩn của tay vừa vào, xác nhận tắt; Đặt lại thì về Rảnh.
    await card.getByRole('button', { name: /^Kết nối/ }).click();
    await expect(page.getByTestId('arm-follower-status')).toContainText('Đã kết nối');
    await alert.getByRole('button', { name: 'Đặt lại', exact: true }).click();
    await expect(page.getByTestId('session-status')).toContainText('Rảnh');
    await expect(page.getByTestId('estop-incomplete')).toHaveCount(0);
  });
}
