// SPDX-License-Identifier: Apache-2.0
// WP-107: màn Thiết bị, Kiểm tra, Calibrate trên runtime thật (HAL SO-101, StsBus) với robot ảo (BasicRig).
// Ở bước ghi biên độ, tay ảo tự quét lần lượt từng khớp, 3 s mỗi khớp (shoulder_pan trước, gripper cuối),
// nên luồng đủ 6 khớp mất khoảng 18 s; test chờ theo cột Kết quả trên màn, không theo giờ.
// T1.7 nhìn từ UI: calibrate leader và follower, min/max cập nhật trực tiếp, huỷ giữa chừng, file LeRobot.
// TUI.1 axe ở các trạng thái chính, 1280, 1024 và 390 px, sáng và tối. TUI.2 cả luồng bằng bàn phím.
// TUI.3: lỗi driver hiện tiếng Việt kèm cách xử lý.
import { expect, test, type Page } from '@playwright/test';
import {
  connectVirtual,
  expectNoOverflow,
  expectNoSeriousA11y,
  goScreen,
  shot,
  watchConsole,
} from './helpers.ts';

/**
 * Chờ mọi khớp (trừ `except`) báo OK trong bảng biên độ đang ghi: tay ảo đã quét tới gripper. Bảng đang
 * ghi có 5 dòng (wrist_roll cố định 0–4095, không đo).
 */
async function waitSwept(page: Page, except: readonly string[] = []): Promise<void> {
  const ok = page.locator('tr[data-motor] .level-ok');
  await expect(ok).toHaveCount(5 - except.length, { timeout: 30_000 });
  for (const m of except) {
    await expect(page.locator(`tr[data-motor="${m}"] .level-ok`)).toHaveCount(0);
  }
}

async function spanOf(page: Page, motor: string): Promise<number> {
  const min = Number(await page.getByTestId(`min-${motor}`).first().textContent());
  const max = Number(await page.getByTestId(`max-${motor}`).first().textContent());
  return max - min;
}

/** Chạy hết luồng calibrate cho tay đang chọn, trả nội dung file tải về. */
async function calibrate(page: Page): Promise<string> {
  await page.getByRole('button', { name: 'Bắt đầu calibrate' }).click();
  await expect(page.getByRole('heading', { level: 2, name: /Bước 1\/3/ })).toBeFocused();
  await page.getByRole('button', { name: 'Đã đỡ tay, bắt đầu' }).click();
  await page.getByRole('button', { name: 'Đã đặt giữa, ghi vị trí' }).click();
  await expect(page.getByRole('heading', { level: 2, name: /Bước 3\/3/ })).toBeVisible();
  await page.getByRole('button', { name: 'Bắt đầu ghi' }).click();
  // Min/max lớn dần theo sự kiện runtime.calibration.range khi "người" xoay khớp.
  await expect.poll(() => spanOf(page, 'shoulder_pan'), { timeout: 8000 }).toBeGreaterThan(200);
  await expect.poll(() => spanOf(page, 'shoulder_pan'), { timeout: 8000 }).toBeGreaterThan(2000);
  // HAL không lưu khi còn khớp min = max: chờ tay ảo quét hết.
  await waitSwept(page);
  await page.getByRole('button', { name: 'Dừng ghi' }).click();
  await page.getByRole('button', { name: 'Lưu calibration' }).click();
  await expect(page.getByRole('heading', { level: 2, name: 'Kết quả calibrate' })).toBeVisible();
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: /^Tải file .*\.json$/ }).click(),
  ]);
  const path = await download.path();
  const fs = await import('node:fs/promises');
  return fs.readFile(path, 'utf8');
}

test.describe('calibrate trên robot ảo', () => {
  test.use({ viewport: { width: 1280, height: 900 } });

  test('follower rồi leader: min/max trực tiếp, lưu file đúng dạng LeRobot', async ({ page }) => {
    test.setTimeout(120_000);
    const errors = watchConsole(page);
    await connectVirtual(page, 'follower');
    await page
      .getByTestId('arm-leader')
      .getByRole('button', { name: /^Kết nối/ })
      .click();
    await expect(page.getByTestId('device-chip')).toContainText('2 tay đã kết nối');
    await goScreen(page, 'Calibrate');

    const text = await calibrate(page);
    const cal = JSON.parse(text) as Record<string, Record<string, number>>;
    expect(Object.keys(cal)).toEqual([
      'shoulder_pan',
      'shoulder_lift',
      'elbow_flex',
      'wrist_flex',
      'wrist_roll',
      'gripper',
    ]);
    expect(Object.keys(cal['gripper']!)).toEqual([
      'id',
      'drive_mode',
      'homing_offset',
      'range_min',
      'range_max',
    ]);
    expect(text).toBe(JSON.stringify(cal, null, 4));
    expect(text.endsWith('\n')).toBe(false);
    await expect(page.getByText('robots/so101_follower/follower_a.json')).toBeVisible();
    await shot(page, 'calibrate-ket-qua');
    await page.getByRole('button', { name: 'Xong' }).click();

    await page.getByRole('radio', { name: 'Tay leader' }).check();
    const leaderText = await calibrate(page);
    expect(Object.keys(JSON.parse(leaderText) as object)).toHaveLength(6);
    await expect(page.getByText('teleoperators/so101_leader/leader_a.json')).toBeVisible();

    await goScreen(page, 'Thiết bị');
    await expect(page.getByTestId('arm-leader-status')).toContainText('Sẵn sàng');
    await expect(page.getByTestId('arm-follower-status')).toContainText('Sẵn sàng');
    expect(errors).toEqual([]);
  });

  test('huỷ giữa chừng: phiên về Rảnh, calibration cũ giữ nguyên', async ({ page }) => {
    await connectVirtual(page, 'follower');
    await page.getByRole('button', { name: 'Dùng calibration mẫu' }).click();
    await goScreen(page, 'Calibrate');
    await expect(page.getByTestId('max-shoulder_pan')).toHaveText('3361');
    await page.getByRole('button', { name: 'Bắt đầu calibrate' }).click();
    await page.getByRole('button', { name: 'Đã đỡ tay, bắt đầu' }).click();
    await page.getByRole('button', { name: 'Đã đặt giữa, ghi vị trí' }).click();
    await expect(page.getByTestId('session-status')).toContainText('Đang calibrate');
    await page.getByRole('button', { name: 'Bắt đầu ghi' }).click();
    // Tay ảo quét shoulder_pan trước (elbow_flex mới tới ở giây thứ 6).
    await expect.poll(() => spanOf(page, 'shoulder_pan')).toBeGreaterThan(0);
    await page.getByRole('button', { name: 'Huỷ calibrate' }).click();
    await expect(page.locator('.note')).toContainText('Đã huỷ calibrate');
    await expect(page.getByTestId('session-status')).toContainText('Rảnh');
    await expect(page.getByTestId('max-shoulder_pan')).toHaveText('3361');
  });

  test('khớp kẹt: báo hal.calibration_invalid tiếng Việt kèm tên khớp', async ({ page }) => {
    test.setTimeout(90_000);
    await connectVirtual(page, 'follower');
    await goScreen(page, 'Kiểm tra');
    await page.getByLabel('Giả lập lỗi (robot ảo)').selectOption('stuck_joint');
    await goScreen(page, 'Calibrate');
    await page.getByRole('button', { name: 'Bắt đầu calibrate' }).click();
    await page.getByRole('button', { name: 'Đã đỡ tay, bắt đầu' }).click();
    await page.getByRole('button', { name: 'Đã đặt giữa, ghi vị trí' }).click();
    await page.getByRole('button', { name: 'Bắt đầu ghi' }).click();
    await expect.poll(() => spanOf(page, 'shoulder_pan')).toBeGreaterThan(500);
    // Mọi khớp khác quét xong, riêng wrist_flex (servo 4 kẹt cơ khí) vẫn min = max.
    await waitSwept(page, ['wrist_flex']);
    await page.getByRole('button', { name: 'Dừng ghi' }).click();
    await expect(page.locator('tr[data-motor="wrist_flex"]')).toContainText('Chưa xoay');
    await page.getByRole('button', { name: 'Lưu calibration' }).click();
    const alert = page.getByRole('alert').filter({ hasText: 'Calibration chưa hợp lệ' });
    await expect(alert).toContainText('hal.calibration_invalid');
    await expect(alert).toContainText('wrist_flex');
    await expect(alert).toContainText('xoay từng khớp hết cỡ');
    // Vẫn ở bước ghi: ghi lại hoặc huỷ được.
    await expect(page.getByRole('button', { name: 'Ghi lại' })).toBeVisible();
    await page.getByRole('button', { name: 'Huỷ calibrate' }).click();
    await expect(page.getByTestId('session-status')).toContainText('Rảnh');
  });

  test('dừng khẩn giữa lúc calibrate: màn về trạng thái xem, có nút Đặt lại', async ({ page }) => {
    await connectVirtual(page, 'follower');
    await goScreen(page, 'Calibrate');
    await page.getByRole('button', { name: 'Bắt đầu calibrate' }).click();
    await page.getByRole('button', { name: 'Đã đỡ tay, bắt đầu' }).click();
    await page.getByRole('button', { name: 'Đã đặt giữa, ghi vị trí' }).click();
    await page.keyboard.press('Shift+Escape');
    await expect(page.getByTestId('session-status')).toContainText('Đã dừng khẩn');
    await expect(page.locator('.note')).toContainText('dừng giữa chừng');
    await page.getByRole('button', { name: 'Đặt lại' }).click();
    await expect(page.getByTestId('session-status')).toContainText('Rảnh');
  });
});

test.describe('Kiểm tra servo và lỗi driver (TUI.3)', () => {
  test.use({ viewport: { width: 1280, height: 900 } });

  test('quét servo, quá nhiệt, thiếu servo, mất kết nối', async ({ page }) => {
    await connectVirtual(page, 'follower');
    await goScreen(page, 'Kiểm tra');
    await expect(page.getByTestId('diag-summary')).toHaveText('6/6 servo trả lời bình thường.');

    await page.getByLabel('Giả lập lỗi (robot ảo)').selectOption('overheat');
    await page.getByRole('button', { name: 'Quét lại servo' }).click();
    await expect(page.getByTestId('diag-summary')).toHaveText('1 servo cần xử lý.');
    await expect(page.locator('tr[data-level="error"]')).toContainText('Servo quá nhiệt');
    await expect(page.locator('.hint-row')).toContainText('để servo nguội vài phút');
    await shot(page, 'kiem-tra-qua-nhiet');

    // Lỗi mới thay lỗi cũ: chỉ còn wrist_flex (servo 4) không trả lời.
    await page.getByLabel('Giả lập lỗi (robot ảo)').selectOption('motor_missing');
    await page.getByRole('button', { name: 'Quét lại servo' }).click();
    await expect(page.locator('tr[data-level="error"]')).toContainText('Thiếu servo trên bus');
    await expect(page.locator('tr[data-level="error"]')).toContainText('wrist_flex');

    // HAL trả mất kết nối thành một dòng chẩn đoán của cả bus (không ném lỗi), kèm cách xử lý.
    await page.getByLabel('Giả lập lỗi (robot ảo)').selectOption('disconnect');
    await page.getByRole('button', { name: 'Quét lại servo' }).click();
    await expect(page.getByTestId('diag-summary')).toHaveText('Không đọc được bus của tay này.');
    await expect(page.locator('tr[data-level="error"]')).toContainText('Mất kết nối với tay máy');
    await expect(page.locator('.hint-row')).toContainText('cắm lại rồi kết nối lại');
  });

  test('torque bật/tắt, trạng thái đọc được bằng aria-pressed', async ({ page }) => {
    await connectVirtual(page, 'follower');
    await goScreen(page, 'Kiểm tra');
    const torque = page.getByRole('button', { name: /^Torque/ });
    await expect(torque).toHaveAttribute('aria-pressed', 'false');
    await torque.click();
    await expect(torque).toHaveAttribute('aria-pressed', 'true');
    await expect(torque).toHaveText('Torque: Bật');
  });
});

const STATES: readonly { name: string; setup: (page: Page) => Promise<void> }[] = [
  {
    name: 'thiết bị đã kết nối',
    setup: async (page) => {
      await connectVirtual(page, 'follower');
    },
  },
  {
    name: 'kiểm tra có lỗi',
    setup: async (page) => {
      await connectVirtual(page, 'follower');
      await goScreen(page, 'Kiểm tra');
      await page.getByLabel('Giả lập lỗi (robot ảo)').selectOption('low_voltage');
      await page.getByRole('button', { name: 'Quét lại servo' }).click();
      // HAL báo mọi bit lỗi trong byte trạng thái servo ở mức error (bản giả từng báo warn).
      await expect(page.locator('tr[data-level="error"]')).toContainText('Điện áp nguồn thấp');
    },
  },
  {
    name: 'calibrate đang ghi',
    setup: async (page) => {
      await connectVirtual(page, 'follower');
      await goScreen(page, 'Calibrate');
      await page.getByRole('button', { name: 'Bắt đầu calibrate' }).click();
      await page.getByRole('button', { name: 'Đã đỡ tay, bắt đầu' }).click();
      await page.getByRole('button', { name: 'Đã đặt giữa, ghi vị trí' }).click();
      await page.getByRole('button', { name: 'Bắt đầu ghi' }).click();
      await expect.poll(() => spanOf(page, 'shoulder_pan')).toBeGreaterThan(1000);
    },
  },
];

for (const width of [1280, 1024, 390] as const) {
  for (const scheme of ['light', 'dark'] as const) {
    test.describe(`TUI.1 ${width}px ${scheme === 'light' ? 'sáng' : 'tối'}`, () => {
      test.use({ viewport: { width, height: 900 }, colorScheme: scheme });
      for (const st of STATES) {
        test(`${st.name}: axe 0 serious/critical, không tràn ngang`, async ({ page }) => {
          const errors = watchConsole(page);
          await st.setup(page);
          await expectNoSeriousA11y(page);
          await expectNoOverflow(page);
          await shot(page, `${st.name.replaceAll(' ', '-')}-${width}-${scheme}`);
          expect(errors).toEqual([]);
        });
      }
    });
  }
}

test.describe('TUI.2 bàn phím', () => {
  test.use({ viewport: { width: 1280, height: 900 } });

  /** Tab tới phần tử (giới hạn số lần bấm) rồi bấm phím. */
  async function tabTo(
    page: Page,
    name: string | RegExp,
    key = 'Enter',
    role: 'button' | 'radio' = 'button',
  ) {
    const el = page.getByRole(role, { name });
    for (let i = 0; i < 60; i++) {
      if (await el.evaluate((e) => e === document.activeElement)) break;
      await page.keyboard.press('Tab');
    }
    await expect(el).toBeFocused();
    await page.keyboard.press(key);
  }

  test('kết nối, kiểm tra, calibrate chỉ bằng bàn phím', async ({ page }) => {
    test.setTimeout(90_000);
    await page.goto('/thiet-bi');
    await tabTo(page, 'Kết nối tay follower');
    await expect(page.getByTestId('arm-follower-status')).toContainText('Đã kết nối');

    const nav = page.getByRole('navigation', { name: 'Các màn của Platform' });
    await nav.getByRole('link', { name: 'Calibrate', exact: true }).focus();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('heading', { level: 1 })).toBeFocused();
    await tabTo(page, 'Bắt đầu calibrate');
    await expect(page.getByRole('heading', { level: 2, name: /Bước 1\/3/ })).toBeFocused();
    await tabTo(page, 'Đã đỡ tay, bắt đầu', 'Space');
    await tabTo(page, 'Đã đặt giữa, ghi vị trí', 'Space');
    await tabTo(page, 'Bắt đầu ghi');
    await waitSwept(page);
    await expect.poll(() => spanOf(page, 'gripper')).toBeGreaterThan(800);
    await tabTo(page, 'Dừng ghi');
    await tabTo(page, 'Lưu calibration');
    await expect(page.getByRole('heading', { level: 2, name: 'Kết quả calibrate' })).toBeVisible();
  });
});
