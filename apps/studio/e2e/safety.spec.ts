// SPDX-License-Identifier: Apache-2.0
// PLAN 3.5, 3.6 (UI mục 1–4): `estopping` hiện "Đang dừng" và khoá điều khiển; dừng khẩn chưa xác nhận báo
// đỏ, hướng dẫn ngắt nguồn, liệt kê tay chưa tắt, không hiện "đã dừng", reset lỗi vẫn giữ cảnh báo; fault
// khi teleop đếm ngược hạn giữ theo `holdUntil`. TUI.1 cho các trạng thái này ở 390, 1024 và 1280 px, sáng/tối.
// Chạy trên runtime thật với robot ảo. Fault giữa teleop gây bằng rút USB ảo của leader: vòng teleop của
// runtime (như sync_read của LeRobot) không đọc byte lỗi servo, nên quá nhiệt không làm phiên fault; follower
// còn kết nối nên giữ vị trí rồi tắt torque khi hết hạn.
import { expect, test, type Page } from '@playwright/test';
import {
  connectVirtual,
  expectNoOverflow,
  expectNoSeriousA11y,
  goScreen,
  shot,
} from './helpers.ts';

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

/** Ghi mọi chữ của ô trạng thái phiên (MutationObserver), để thấy cả trạng thái chỉ kéo dài vài chục ms. */
async function recordStatus(page: Page): Promise<() => Promise<string[]>> {
  await page.evaluate(() => {
    const el = document.querySelector('[data-testid="session-status"]')!;
    const w = window as unknown as { __states: string[] };
    w.__states = [el.textContent ?? ''];
    new MutationObserver(() => {
      const t = el.textContent ?? '';
      if (w.__states.at(-1) !== t) w.__states.push(t);
    }).observe(el, { subtree: true, childList: true, characterData: true });
  });
  return () => page.evaluate(() => (window as unknown as { __states: string[] }).__states);
}

async function simFault(page: Page, role: 'leader' | 'follower', fault: string): Promise<void> {
  await goScreen(page, 'Kiểm tra');
  await page
    .getByRole('radio', { name: role === 'leader' ? 'Tay leader' : 'Tay follower' })
    .check();
  await page.getByLabel('Giả lập lỗi (robot ảo)').selectOption(fault);
}

test.describe('dừng khẩn có xác nhận', () => {
  test.use({ viewport: { width: 1280, height: 900 } });

  test('estopping rồi estopped; màn bị khoá khi đang dừng', async ({ page }) => {
    await teleop(page);
    const states = await recordStatus(page);
    await page.getByRole('button', { name: 'Dừng khẩn' }).click();
    await expect(page.getByTestId('session-status')).toContainText('Đã dừng khẩn');
    const seen = (await states()).map((s) => s.replace('Phiên:', '').trim());
    expect(seen.indexOf('Đang dừng')).toBeGreaterThan(-1);
    expect(seen.indexOf('Đang dừng')).toBeLessThan(seen.indexOf('Đã dừng khẩn'));
  });

  test('chưa xác nhận tắt lực giữ: báo đỏ, ngắt nguồn, liệt kê tay; reset lỗi vẫn giữ', async ({
    page,
  }) => {
    await teleop(page);
    await simFault(page, 'follower', 'disconnect');
    await expect(page.getByTestId('session-status')).toContainText('Có lỗi');
    const states = await recordStatus(page);
    await page.keyboard.press('Shift+Escape');
    const alert = page.getByTestId('estop-incomplete');
    await expect(alert).toBeVisible();
    await expect(alert).toHaveAttribute('role', 'alert');
    await expect(alert).toContainText('Chưa xác nhận tắt được lực giữ. Ngắt nguồn servo ngay.');
    await expect(alert).toContainText('Rút nguồn điện của tay máy');
    await expect(page.getByTestId('estop-incomplete-arms')).toContainText('Tay follower');
    await expect(page.getByTestId('estop-incomplete-arms')).not.toContainText('Tay leader');
    await expect(page.getByTestId('session-status')).toContainText('Chưa tắt được lực giữ');
    // Không lúc nào hiện trạng thái đã dừng.
    await expect(page.getByText('Đã dừng khẩn')).toHaveCount(0);
    expect((await states()).some((s) => s.includes('Đã dừng khẩn'))).toBe(false);
    await shot(page, 'estop-incomplete-1280');

    // Đặt lại khi tay vẫn chưa xác nhận: cảnh báo ngắt nguồn còn nguyên.
    await alert.getByRole('button', { name: 'Đã ngắt nguồn, đặt lại' }).click();
    await expect(alert).toContainText('Đặt lại chưa được');
    await expect(alert).toContainText('Ngắt nguồn servo ngay');
    await expectNoSeriousA11y(page);

    // Cắm lại cáp. Cổng đã mất không tự sống lại (như WebSerial): ngắt rồi kết nối lại follower, đặt lại.
    await page.getByLabel('Giả lập lỗi (robot ảo)').selectOption('none');
    await goScreen(page, 'Thiết bị');
    const card = page.getByTestId('arm-follower');
    await card.getByRole('button', { name: 'Ngắt kết nối' }).click();
    await card.getByRole('button', { name: /^Kết nối/ }).click();
    await expect(page.getByTestId('arm-follower-status')).toContainText('Đã kết nối');
    await expect(alert).toBeVisible();
    await alert.getByRole('button', { name: 'Đã ngắt nguồn, đặt lại' }).click();
    await expect(page.getByTestId('session-status')).toContainText('Rảnh');
    await expect(page.getByTestId('estop-incomplete')).toHaveCount(0);
  });

  test('dừng khẩn giữa calibrate: cảnh báo calibrate đang dở tới khi Đặt lại', async ({ page }) => {
    await connectVirtual(page, 'follower');
    await page
      .getByTestId('arm-follower')
      .getByRole('button', { name: 'Dùng calibration mẫu' })
      .click();
    await goScreen(page, 'Calibrate');
    await page.getByRole('button', { name: 'Bắt đầu calibrate' }).click();
    await page.getByRole('button', { name: 'Đã đỡ tay, bắt đầu' }).click();
    await page.getByRole('button', { name: 'Đã đặt giữa, ghi vị trí' }).click();
    await expect(page.getByRole('heading', { level: 2, name: /Bước 3\/3/ })).toBeVisible();
    await page.keyboard.press('Shift+Escape');
    await expect(page.getByTestId('session-status')).toContainText('Đã dừng khẩn');
    const pending = page.getByTestId('restore-pending');
    await expect(pending).toHaveAttribute('role', 'alert');
    await expect(pending).toContainText(
      'Calibrate đang dở: bật nguồn tay robot và bấm Reset trước khi dùng',
    );
    await expectNoSeriousA11y(page);
    await shot(page, 'restore-pending-1280');
    await page
      .getByRole('alert')
      .filter({ hasText: 'Đã dừng khẩn' })
      .getByRole('button', { name: 'Đặt lại' })
      .click();
    await expect(page.getByTestId('session-status')).toContainText('Rảnh');
    await expect(pending).toHaveCount(0);
  });

  test('fault giữa teleop: đếm ngược hạn giữ, nhắc đỡ tay, hết hạn thì tắt đếm', async ({
    page,
  }) => {
    await teleop(page);
    await simFault(page, 'leader', 'disconnect');
    const alert = page.getByRole('alert').filter({ hasText: 'Mất kết nối với tay máy' });
    await expect(alert).toBeVisible();
    const hold = page.getByTestId('hold-countdown');
    await expect(hold).toContainText('Đỡ tay máy');
    const first = Number(await hold.getAttribute('data-left'));
    expect(first).toBeGreaterThanOrEqual(2);
    expect(first).toBeLessThanOrEqual(3);
    await shot(page, 'fault-countdown-1280');
    await expect(hold).toContainText('Hết hạn giữ', { timeout: 6000 });
    await expect(hold).toHaveAttribute('data-left', '0');
    // Lỗi gốc vẫn hiện, không bị thay bằng watchdog.
    await expect(alert).toContainText('bus.disconnected');
  });
});

for (const width of [1280, 1024, 390] as const) {
  for (const scheme of ['light', 'dark'] as const) {
    test(`an toàn TUI.1 ${width}px ${scheme === 'light' ? 'sáng' : 'tối'}`, async ({ page }) => {
      // Teleop, hạn giữ, hai lần axe: máy có tải vượt 30 s mặc định, nên nới riêng test này.
      test.setTimeout(90_000);
      await page.setViewportSize({ width, height: 900 });
      await page.emulateMedia({ colorScheme: scheme });
      await teleop(page);
      await simFault(page, 'leader', 'disconnect');
      await expect(page.getByTestId('hold-countdown')).toBeVisible();
      await expectNoSeriousA11y(page);
      await expectNoOverflow(page);
      await shot(page, `fault-countdown-${width}-${scheme}`);
      await simFault(page, 'follower', 'disconnect');
      await page.getByRole('button', { name: 'Dừng khẩn' }).click();
      await expect(page.getByTestId('estop-incomplete')).toBeVisible();
      await expectNoSeriousA11y(page);
      await expectNoOverflow(page);
      await shot(page, `estop-incomplete-${width}-${scheme}`);
    });
  }
}

// Không gửi được lệnh dừng khẩn (control.worker không tải được, RPC hết giờ): Shift+Esc báo y như bấm nút, có câu
// hiện ra và được đọc (role=alert), không bao giờ hiện "Đã dừng khẩn".
test.describe('dừng khẩn không gửi được lệnh', () => {
  for (const width of [1280, 390] as const) {
    for (const way of ['Shift+Esc', 'nút Dừng khẩn'] as const) {
      test(`${way}, ${width}px: báo "Không gửi được", hiện và đọc một lần`, async ({ page }) => {
        await page.setViewportSize({ width, height: 900 });
        await page.context().route(/control\.worker[^/]*\.js(\?|$)/, (r) => r.abort());
        await page.goto('/teleop');
        // Không chờ trạng thái worker: kho tự khởi động lại worker lỗi, nên chip có thể đứng ở "Đang khởi động".
        await expect(page.getByRole('heading', { level: 1 })).toHaveText('Teleop');
        const note = page.locator('#estop-note');
        await expect(note).toBeEmpty();
        if (way === 'Shift+Esc') await page.keyboard.press('Shift+Escape');
        else await page.getByRole('button', { name: 'Dừng khẩn' }).click();
        const sent = page.getByRole('alert').filter({ hasText: 'Không gửi được lệnh dừng khẩn' });
        await expect(sent).toHaveCount(1, { timeout: 15_000 });
        await expect(sent).toBeVisible();
        await expect(sent).toContainText('Ngắt nguồn tay máy');
        await expect(page.getByText('Đã dừng khẩn')).toHaveCount(0);
        await expectNoSeriousA11y(page);
        await expectNoOverflow(page);
        await shot(page, `estop-send-failed-${width}`);
      });
    }
  }
});
