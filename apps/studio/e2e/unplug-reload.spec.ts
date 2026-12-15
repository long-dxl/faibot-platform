// SPDX-License-Identifier: Apache-2.0
// Cảnh báo ngắt nguồn qua tải lại trang: runtime mới không biết servo cũ còn giữ lực, nên cảnh báo còn (sessionStorage),
// chỉ một hướng dẫn (nối lại tay, Dừng khẩn), không nút Đặt lại, chip không báo "Rảnh". Dừng khẩn xác nhận mọi tay
// thì hết, tải lại không hiện lại. Không còn tay để nối: nút "Tôi đã rút nguồn" và hộp xác nhận. Runtime thật với
// robot ảo, 1280 và 390 px, sáng và tối.
import { expect, test, type Page } from '@playwright/test';
import {
  connectVirtual,
  expectNoOverflow,
  expectNoSeriousA11y,
  goScreen,
  shot,
} from './helpers.ts';

const UNPLUGGED = 'Tôi đã rút nguồn';

const CARRIED =
  'Platform vừa khởi động lại nên chưa biết servo đã tắt lực giữ chưa. Kết nối lại các tay, rồi bấm Dừng khẩn ở thanh trên để kiểm tra lực giữ; khi mọi tay xác nhận tắt, cảnh báo sẽ hết.';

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
  test(`${width}px: tải lại trang giữ cảnh báo ngắt nguồn tới khi dừng khẩn xác nhận`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 900 });
    await teleop(page);
    await goScreen(page, 'Kiểm tra');
    await page.getByRole('radio', { name: 'Tay follower' }).check();
    await page.getByLabel('Giả lập lỗi (robot ảo)').selectOption('disconnect');
    await expect(page.getByTestId('session-status')).toContainText('Có lỗi');
    await page.keyboard.press('Shift+Escape');
    await expect(page.getByTestId('estop-incomplete')).toBeVisible();

    // Tải lại: runtime mới ở idle, cảnh báo vẫn còn, một câu hướng dẫn, không nút Đặt lại.
    await page.reload();
    const chip = page.getByTestId('session-status');
    await expect(chip).toContainText('Chưa tắt được lực giữ', { timeout: 15_000 });
    const alert = page.getByTestId('estop-incomplete');
    await expect(alert).toBeVisible();
    await expect(alert).toHaveAttribute('role', 'alert');
    await expect(alert).toContainText(CARRIED);
    await expect(page.getByRole('alert').filter({ hasText: CARRIED })).toHaveCount(1);
    await expect(page.getByText(CARRIED)).toHaveCount(1);
    // Không tay nào đang nối: chỉ một nút, "Tôi đã rút nguồn".
    await expect(alert.getByRole('button')).toHaveCount(1);
    await expect(alert.getByRole('button', { name: UNPLUGGED })).toBeVisible();
    await expect(alert).not.toContainText('Đặt lại');
    await expect(page.getByTestId('estop-incomplete-arms')).toContainText('Tay follower');
    await expectNoSeriousA11y(page);
    await expectNoOverflow(page);
    await shot(page, `unplug-reload-${width}`);

    // Dừng khẩn khi chưa nối tay nào: không servo nào được kiểm, cảnh báo còn.
    await page.getByRole('button', { name: 'Dừng khẩn' }).click();
    await expect(chip).toHaveAttribute('data-state', 'estopped');
    await expect(chip).toContainText('Chưa tắt được lực giữ');
    await expect(alert).toContainText(CARRIED);
    await expect(alert.getByRole('button')).toHaveCount(1);
    await expect(page.getByTestId('estop-incomplete-arms')).toContainText('Tay follower');

    // Nối lại hai tay (trang tải lại lần nữa: vẫn giữ), rồi Dừng khẩn: mọi tay xác nhận thì hết cảnh báo.
    await connectVirtual(page, 'leader');
    await expect(page.getByTestId('estop-incomplete')).toContainText(CARRIED);
    // Leader không nằm trong danh sách cảnh báo: vẫn được tự xác nhận cho follower.
    await expect(
      page.getByTestId('estop-incomplete').getByRole('button', { name: UNPLUGGED }),
    ).toBeVisible();
    const card = page.getByTestId('arm-follower');
    await card.getByRole('button', { name: /^Kết nối/ }).click();
    await expect(page.getByTestId('arm-follower-status')).toContainText('Đã kết nối');
    await expect(page.getByTestId('estop-incomplete')).toBeVisible();
    // Follower trong danh sách đang nối: không còn nút tự xác nhận, phải Dừng khẩn đọc lại torque.
    await expect(page.getByTestId('estop-incomplete').getByRole('button')).toHaveCount(0);
    await page.getByRole('button', { name: 'Dừng khẩn' }).click();
    await expect(chip).toContainText('Đã dừng khẩn');
    await expect(page.getByTestId('estop-incomplete')).toHaveCount(0);

    await page.reload();
    await expect(chip).toContainText('Rảnh', { timeout: 15_000 });
    await expect(page.getByTestId('estop-incomplete')).toHaveCount(0);
    await expect(page.getByTestId('unplug-power')).toHaveCount(0);
  });
}

/** Cảnh báo dừng khẩn chưa trọn của lần trước, như Platform lưu ở sessionStorage trước khi tải lại. */
const KEPT = JSON.stringify({
  estopIncomplete: {
    code: 'runtime.estop_incomplete',
    message: '',
    detail: { roles: 'follower', motors: 'follower.gripper', action: 'unplug_power' },
  },
  unplugPower: null,
});

async function carriedOver(page: Page): Promise<void> {
  await page.goto('/thiet-bi');
  await page.evaluate((v) => sessionStorage.setItem('studio-unplug-warning', v), KEPT);
  await page.reload();
  await expect(page.getByTestId('session-status')).toContainText('Chưa tắt được lực giữ', {
    timeout: 15_000,
  });
}

for (const width of [1280, 390] as const) {
  for (const scheme of ['light', 'dark'] as const) {
    test(`${width}px ${scheme === 'light' ? 'sáng' : 'tối'}: không còn tay để nối, "Tôi đã rút nguồn" xoá cảnh báo sau khi xác nhận`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 900 });
      await page.emulateMedia({ colorScheme: scheme });
      await carriedOver(page);
      const alert = page.getByTestId('estop-incomplete');
      const open = alert.getByRole('button', { name: UNPLUGGED });
      await open.click();

      // Hộp xác nhận: focus vào Huỷ, nêu tay, nói rõ torque có thể còn bật.
      const dialog = page.getByRole('alertdialog', { name: 'Xác nhận đã rút nguồn servo?' });
      await expect(dialog).toBeVisible();
      await expect(dialog).toContainText('Tay follower');
      await expect(dialog).toContainText('torque có thể vẫn bật');
      await expect(dialog.getByRole('button', { name: 'Huỷ' })).toBeFocused();
      await expectNoSeriousA11y(page);
      await expectNoOverflow(page);
      await shot(page, `unplug-confirm-${width}-${scheme}`);

      // Esc huỷ: cảnh báo còn, focus về nút.
      await page.keyboard.press('Escape');
      await expect(dialog).toHaveCount(0);
      await expect(open).toBeFocused();
      await expect(alert).toContainText(CARRIED);

      // Tab ra ngoài hộp rồi Esc: vẫn huỷ.
      await open.click();
      await dialog.getByRole('button', { name: 'Huỷ' }).press('Tab');
      await expect(dialog.getByRole('button', { name: 'Huỷ' })).not.toBeFocused();
      expect(await dialog.evaluate((d) => d.contains(document.activeElement))).toBe(false);
      await page.keyboard.press('Escape');
      await expect(dialog).toHaveCount(0);
      await expect(alert).toContainText(CARRIED);

      // Huỷ bằng nút cũng giữ cảnh báo.
      await open.click();
      await dialog.getByRole('button', { name: 'Huỷ' }).click();
      await expect(dialog).toHaveCount(0);
      await expect(alert).toBeVisible();

      // Xác nhận: cảnh báo hết, chip về Rảnh, tải lại không hiện lại.
      await open.click();
      await dialog.getByRole('button', { name: 'Đã rút điện, xoá cảnh báo' }).click();
      await expect(alert).toHaveCount(0);
      await expect(page.getByTestId('unplug-power')).toHaveCount(0);
      const chip = page.getByTestId('session-status');
      await expect(chip).toContainText('Rảnh');
      await expect(page.locator('#noi-dung')).toBeFocused();
      await page.reload();
      await expect(chip).toContainText('Rảnh', { timeout: 15_000 });
      await expect(page.getByTestId('estop-incomplete')).toHaveCount(0);
    });
  }
}

test('tay trong danh sách đang nối: không có nút tự xác nhận; hộp đang mở thì đóng khi nối tay', async ({
  page,
}) => {
  await carriedOver(page);
  const alert = page.getByTestId('estop-incomplete');
  await alert.getByRole('button', { name: UNPLUGGED }).click();
  await expect(page.getByTestId('unplug-confirm')).toBeVisible();
  // Nối follower (thẻ thiết bị vẫn ở dưới băng báo, không tải lại trang).
  const card = page.getByTestId('arm-follower');
  await card.getByRole('button', { name: /^Kết nối/ }).click();
  await expect(page.getByTestId('arm-follower-status')).toContainText('Đã kết nối');
  await expect(page.getByTestId('unplug-confirm')).toHaveCount(0);
  await expect(alert).toBeVisible();
  await expect(alert.getByRole('button')).toHaveCount(0);
});

test('Esc sau khi hộp xác nhận rút nguồn đóng thì không bị preventDefault', async ({ page }) => {
  await carriedOver(page);
  // Nghe ở window (sau mọi listener của document trong pha nổi bọt): ghi lại Esc có bị chặn không.
  await page.evaluate(() => {
    const w = window as unknown as { escPrevented: boolean[] };
    w.escPrevented = [];
    window.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') w.escPrevented.push(e.defaultPrevented);
    });
  });
  const prevented = () =>
    page.evaluate(() => (window as unknown as { escPrevented: boolean[] }).escPrevented);
  const alert = page.getByTestId('estop-incomplete');
  const dialog = page.getByTestId('unplug-confirm');

  // Đối chứng: hộp đang mở thì Esc bị hộp nhận (preventDefault) và hộp đóng.
  await alert.getByRole('button', { name: UNPLUGGED }).click();
  await expect(dialog).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  expect(await prevented()).toEqual([true]);

  // Hộp đã đóng (bằng Esc): Esc tiếp theo không bị chặn.
  await page.keyboard.press('Escape');
  await expect.poll(prevented).toEqual([true, false]);

  // Đóng bằng nút Huỷ: cũng không còn listener chặn Esc.
  await alert.getByRole('button', { name: UNPLUGGED }).click();
  await dialog.getByRole('button', { name: 'Huỷ' }).click();
  await expect(dialog).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect.poll(prevented).toEqual([true, false, false]);
  await expect(alert).toBeVisible();
});
