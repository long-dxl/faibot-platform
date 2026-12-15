// SPDX-License-Identifier: Apache-2.0
// ML.10 (bản giả, trước khi runtime thật của bản gọn gộp): Faibot M1 bản gọn trên robot ảo của runtime giả.
// - Đế khoá (plugin chưa khai trần): chọn robot → 16 servo theo file cấu hình → calibrate kiểu SO-101 → teleop không
//   leader: jog tay bằng phím, về gốc lift rồi nâng; "Đế khoá" kèm lý do, phím đế không có tác dụng, không có nút mở.
// - Có trần (ghép đôi + base): 20 servo; đế chạy khi giữ phím; keyup, blur, tab ẩn, gamepad rút, thả deadman, mất
//   keyup (trang treo, watchdog) đều làm đế dừng; dừng khẩn dừng bánh và đòi thả phím; ghi 3 camera, chặn ghi khi lift
//   chưa về gốc; mở lại Platform thì calibration dùng lại, lift về "chưa về gốc".
// - Trạm bàn: 12 servo tay, không đế/lift trên màn, ghi không bị chặn vì lift.
// axe sạch, 1280 và 390 px, sáng và tối.
import { expect, test, type Page } from '@playwright/test';
import {
  expectNoOverflow,
  expectNoSeriousA11y,
  goScreen,
  recordEpisode,
  shot,
} from '../helpers.ts';

const VARIANT_KEY = 'studio-e2e-m1lite';

async function useVariant(
  page: Page,
  v: { layout: 'single' | 'paired'; base: boolean; liftLocked?: boolean },
) {
  await page.addInitScript(([k, val]) => sessionStorage.setItem(k, val), [
    VARIANT_KEY,
    JSON.stringify(v),
  ] as const);
}

/** Gamepad giả điều khiển được từ test (Web Gamepad API). */
async function fakeGamepad(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const state = { connected: false, buttons: [] as boolean[], axes: [0, 0, 0, 0] };
    (window as unknown as { __pad: typeof state }).__pad = state;
    Object.defineProperty(navigator, 'getGamepads', {
      configurable: true,
      value: () =>
        state.connected
          ? [
              {
                connected: true,
                mapping: 'standard',
                axes: state.axes,
                buttons: Array.from({ length: 17 }, (_, i) => ({
                  pressed: state.buttons[i] === true,
                })),
              },
            ]
          : [],
    });
  });
}

async function pad(page: Page, patch: { connected?: boolean; lb?: boolean; y?: number }) {
  await page.evaluate((p) => {
    const s = (
      window as unknown as {
        __pad: { connected: boolean; buttons: boolean[]; axes: number[] };
      }
    ).__pad;
    if (p.connected !== undefined) {
      s.connected = p.connected;
      window.dispatchEvent(new Event(p.connected ? 'gamepadconnected' : 'gamepaddisconnected'));
    }
    if (p.lb !== undefined) s.buttons[4] = p.lb;
    if (p.y !== undefined) s.axes[1] = p.y;
  }, patch);
}

async function connectLite(page: Page, servos: number): Promise<void> {
  await page.goto('/thiet-bi');
  const f = page.getByTestId('arm-follower');
  await f.getByRole('radio', { name: 'Faibot M1 bản gọn' }).check();
  await f.getByRole('button', { name: /^Kết nối tay follower Faibot M1 bản gọn/ }).click();
  await expect(f.getByTestId('arm-follower-status')).toContainText('Đã kết nối');
  await expect(f.getByTestId('servo-table').locator('tbody tr')).toHaveCount(servos);
}

const num = async (page: Page, testId: string, fallback: number): Promise<number> => {
  const v = await page.getByTestId(testId).getAttribute('data-value');
  return v === null ? fallback : Number(v);
};

async function expectBaseMoving(page: Page): Promise<void> {
  await expect.poll(() => num(page, 'follower-x', 0), { timeout: 5000 }).toBeGreaterThan(0);
}

async function expectBaseStopped(page: Page, timeout = 2000): Promise<void> {
  await expect.poll(() => num(page, 'follower-x', 1), { timeout }).toBe(0);
}

async function a11y(page: Page, name: string) {
  await expectNoSeriousA11y(page);
  await expectNoOverflow(page);
  await shot(page, name);
}

for (const width of [1280, 390] as const) {
  for (const scheme of ['light', 'dark'] as const) {
    test(`ML.10 ${width}px ${scheme}: đế khoá, calibrate 2 tay, jog không leader, lift về gốc rồi nâng`, async ({
      page,
    }) => {
      test.setTimeout(120_000);
      await page.setViewportSize({ width, height: 900 });
      await page.emulateMedia({ colorScheme: scheme });
      await connectLite(page, 16);
      const table = page.getByTestId('servo-table');
      await expect(table.locator('tr[data-servo="lift_axis"]')).toContainText(
        'Lift, về gốc mỗi phiên',
      );
      await expect(table.locator('tr[data-kind="aux"]')).toHaveCount(3);
      await expect(table.locator('tr[data-kind="pair"]')).toHaveCount(0);
      await a11y(page, `m1lite-thiet-bi-${width}-${scheme}`);

      // Calibrate kiểu SO-101: mọi servo tay của cấu hình (xoay cổ tay cố định), 3 bánh 0–4095 trong file.
      await goScreen(page, 'Calibrate');
      await page.getByRole('button', { name: 'Bắt đầu calibrate' }).click();
      await page.getByRole('button', { name: 'Đã đỡ hai tay, bắt đầu' }).click();
      await page.getByRole('button', { name: 'Đã đặt giữa hai tay, ghi vị trí' }).click();
      await page.getByRole('button', { name: 'Bắt đầu ghi' }).click();
      const live = page.getByTestId('range-table');
      await expect(live.locator('tbody tr[data-motor]')).toHaveCount(10);
      await expect(live.locator('tr[data-motor="arm_right_gripper"]')).toHaveCount(1);
      await page.waitForTimeout(3500);
      await page.getByRole('button', { name: 'Dừng ghi' }).click();
      await a11y(page, `m1lite-calibrate-${width}-${scheme}`);
      await page.getByRole('button', { name: 'Lưu calibration' }).click();
      await expect(
        page.getByRole('heading', { level: 2, name: 'Kết quả calibrate' }),
      ).toBeVisible();
      await expect(page.getByText('robots/faibot_m1_lite/follower_a.json')).toBeVisible();
      const file = await page.evaluate(() =>
        localStorage.getItem('faibotic.calibration/robots/faibot_m1_lite/follower_a.json'),
      );
      const cal = JSON.parse(file ?? '{}') as Record<
        string,
        { range_min: number; range_max: number }
      >;
      expect(Object.keys(cal)).toHaveLength(15);
      expect(cal['base_left_wheel']).toMatchObject({ range_min: 0, range_max: 4095 });

      // Teleop không leader (không cần tay leader).
      await goScreen(page, 'Teleop');
      await expect(page.getByTestId('m1lite-twin-placeholder')).toBeVisible();
      await expect(page.getByRole('radio', { name: 'Không leader' })).toBeChecked();
      await page.getByRole('button', { name: 'Bắt đầu teleop' }).click();
      await expect(page.getByTestId('session-status')).toContainText('Đang teleop');
      const base = page.getByTestId('base-state');
      await expect(base.getByTestId('base-locked')).toHaveText('Đế khoá');
      await expect(base).toContainText('chưa khai trần tốc độ');
      await expect(base.getByRole('button')).toHaveCount(0);
      const keymap = page.getByTestId('m1lite-keymap');
      await expect(keymap).not.toContainText('Tiến / lùi');
      await expect(keymap).toContainText('Nâng / hạ lift');
      await expect(keymap).toContainText('shoulder_pan');

      // Jog: giữ phím 2 thì pan trái tăng; phím w (đế) không có tác dụng.
      const before = await num(page, 'follower-arm_left_shoulder_pan', 0);
      await page.keyboard.down('2');
      await expect
        .poll(() => num(page, 'follower-arm_left_shoulder_pan', 0))
        .toBeGreaterThan(before + 3);
      await page.keyboard.up('2');
      await page.keyboard.down('w');
      await page.waitForTimeout(400);
      await page.keyboard.up('w');
      await expectBaseStopped(page, 500);

      // Lift: chưa về gốc thì không nâng; về gốc rồi giữ u để nâng.
      const lift = page.getByTestId('lift-state');
      await expect(lift).toHaveAttribute('data-lift', 'not_homed');
      await page.getByRole('button', { name: 'Về gốc lift' }).click();
      await expect(lift).toHaveAttribute('data-lift', 'ready', { timeout: 5000 });
      await page.keyboard.down('u');
      await expect.poll(() => num(page, 'follower-lift_axis', 0)).toBeGreaterThan(30);
      await page.keyboard.up('u');
      await a11y(page, `m1lite-teleop-khoa-${width}-${scheme}`);
    });
  }
}

test.describe('ML.10 có trần đế (ghép đôi)', () => {
  test.setTimeout(180_000);

  test('đế chạy khi giữ; mọi đường deadman làm đế dừng; dừng khẩn đòi thả; ghi 3 camera; mở lại', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await useVariant(page, { layout: 'paired', base: true });
    await fakeGamepad(page);
    await connectLite(page, 20);
    await expect(page.getByTestId('servo-table').locator('tr[data-kind="pair"]')).toHaveCount(4);
    const f = page.getByTestId('arm-follower');
    await f.getByRole('button', { name: 'Dùng calibration mẫu' }).click();
    await expect(f.getByTestId('arm-follower-status')).toContainText('Sẵn sàng');
    for (const name of ['forward', 'wrist_left', 'wrist_right']) {
      await page.getByRole('combobox', { name: 'Tên', exact: true }).selectOption(name);
      await page.getByRole('combobox', { name: 'Nguồn camera' }).selectOption('fake');
      await page.getByRole('button', { name: 'Thêm camera' }).click();
      await expect(page.getByTestId(`camera-${name}`)).toBeVisible();
    }

    await goScreen(page, 'Teleop');
    await page.getByRole('button', { name: 'Bắt đầu teleop' }).click();
    await expect(page.getByTestId('session-status')).toContainText('Đang teleop');
    const base = page.getByTestId('base-state');
    // Lift chưa về gốc: chưa biết độ cao nên đế khoá.
    await expect(base).toHaveAttribute('data-locked', 'lift_not_homed');
    await page.getByRole('button', { name: 'Về gốc lift' }).click();
    await expect(base).toHaveAttribute('data-locked', 'no', { timeout: 5000 });
    await expect(page.getByTestId('m1lite-keymap')).toContainText('Tiến / lùi');
    await a11y(page, 'm1lite-teleop-mo-1280');

    // keyup
    await page.keyboard.down('w');
    await expectBaseMoving(page);
    await page.keyboard.up('w');
    await expectBaseStopped(page);
    // blur
    await page.keyboard.down('w');
    await expectBaseMoving(page);
    await page.evaluate(() => window.dispatchEvent(new Event('blur')));
    await expectBaseStopped(page);
    await page.keyboard.up('w');
    // tab ẩn
    await page.keyboard.down('w');
    await expectBaseMoving(page);
    await page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        get: () => 'hidden',
      });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await expectBaseStopped(page);
    await page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        get: () => 'visible',
      });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await page.keyboard.up('w');
    // gamepad: giữ LB + cần trái lên thì chạy; thả LB thì dừng; rút gamepad thì dừng.
    await pad(page, { connected: true, lb: true, y: -1 });
    await expectBaseMoving(page);
    await pad(page, { lb: false });
    await expectBaseStopped(page);
    await pad(page, { lb: true });
    await expectBaseMoving(page);
    await pad(page, { connected: false });
    await expectBaseStopped(page);
    await pad(page, { lb: false, y: 0 });
    // mất keyup: trang treo khi đang giữ, không còn lệnh gửi lại; watchdog của runtime cho đế phanh.
    await page.keyboard.down('w');
    await expectBaseMoving(page);
    await page.evaluate(() => {
      const t = performance.now();
      while (performance.now() - t < 800) {
        // Treo main thread: không có lệnh gửi lại.
      }
    });
    await expect(page.locator('[data-code="hal.base_watchdog"]').first()).toBeVisible();
    await page.keyboard.up('w');
    await expectBaseStopped(page);

    // Dừng khẩn khi đang giữ: bánh dừng, đòi thả phím; thả rồi mới hết nhắc.
    await page.keyboard.down('w');
    await expectBaseMoving(page);
    await page.getByRole('button', { name: 'Dừng khẩn' }).click();
    await expect(page.getByTestId('session-status')).toContainText('Đã dừng khẩn');
    await expectBaseStopped(page);
    await expect(page.getByTestId('motion-release')).toBeVisible();
    await a11y(page, 'm1lite-dung-khan-1280');
    await page.keyboard.up('w');
    await expect(page.getByTestId('motion-release')).toHaveCount(0);
    await page
      .getByRole('alert')
      .filter({ hasText: 'Đã dừng khẩn' })
      .getByRole('button', { name: 'Đặt lại' })
      .click();
    await expect(page.getByTestId('session-status')).toContainText('Rảnh');

    // Ghi 3 camera; dừng khẩn làm lift mất gốc nên ghi bị chặn tới khi về gốc lại.
    await goScreen(page, 'Ghi dữ liệu');
    for (const c of ['forward', 'wrist_left', 'wrist_right']) {
      await expect(page.getByLabel(new RegExp(`observation\\.images\\.${c}`))).toBeChecked();
    }
    await expect(page.getByTestId('record-m1lite-cameras')).toHaveCount(0);
    await page.getByLabel('Tên dataset trên Hugging Face').fill('lab-robot/m1lite-ml10');
    await page.getByRole('button', { name: 'Mở dataset' }).click();
    await expect(page.getByTestId('record-phase')).toHaveAttribute('data-phase', 'ready');
    await expect(page.getByTestId('record-m1lite-note')).toContainText('16 chiều');
    await page.getByRole('button', { name: 'Bắt đầu teleop' }).click();
    await expect(page.getByTestId('session-status')).toContainText('Đang teleop');
    const block = page.getByTestId('record-lift-block');
    await expect(block).toContainText('Lift chưa về gốc');
    await expect(page.getByRole('button', { name: 'Ghi episode' })).toBeDisabled();
    await a11y(page, 'm1lite-ghi-chan-1280');
    await block.getByRole('button', { name: 'Về gốc lift' }).click();
    await expect(block).toHaveCount(0, { timeout: 5000 });
    await recordEpisode(page, 'Đi tới bàn rồi gắp khối', 20);
    // Lái đế ngay trên màn Ghi (bảng lái có ở đây): vận tốc đi vào episode.
    const vx = async () => Number(await page.getByTestId('base-velocity').getAttribute('data-x'));
    await page.keyboard.down('w');
    await expect.poll(vx, { timeout: 5000 }).toBeGreaterThan(0);
    await page.keyboard.up('w');
    await expect.poll(vx, { timeout: 2000 }).toBe(0);
    await page.getByRole('button', { name: 'Dừng và lưu' }).click();
    await expect(page.getByTestId('record-saved')).toContainText('1 episode');
    await expect(
      page.locator('dd', { hasText: /^forward, wrist_left, wrist_right$/ }),
    ).toBeVisible();
    await a11y(page, 'm1lite-ghi-1280');

    // Mở lại Platform: nối lại thì calibration trên máy được dùng lại, lift về "chưa về gốc".
    await page.reload();
    await connectLite(page, 20);
    const prompt = page.getByRole('button', { name: 'Ghi file xuống servo' });
    if ((await prompt.count()) > 0) await prompt.click();
    await expect(page.getByTestId('arm-follower-status')).toContainText('Sẵn sàng');
    await goScreen(page, 'Teleop');
    await expect(page.getByTestId('lift-state')).toHaveAttribute('data-lift', 'not_homed');
  });

  test('390px tối: bảng lái và đế mở không tràn, axe sạch', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 900 });
    await page.emulateMedia({ colorScheme: 'dark' });
    await useVariant(page, { layout: 'single', base: true });
    await connectLite(page, 16);
    const f = page.getByTestId('arm-follower');
    await f.getByRole('button', { name: 'Dùng calibration mẫu' }).click();
    await expect(f.getByTestId('arm-follower-status')).toContainText('Sẵn sàng');
    await goScreen(page, 'Teleop');
    await page.getByRole('button', { name: 'Bắt đầu teleop' }).click();
    await page.getByRole('button', { name: 'Về gốc lift' }).click();
    await expect(page.getByTestId('base-state')).toHaveAttribute('data-locked', 'no', {
      timeout: 5000,
    });
    await a11y(page, 'm1lite-teleop-mo-390-dark');
  });
});

test('ML.10 trạm bàn (bản giả): 12 servo tay, không đế/lift trên màn, ghi không bị chặn vì lift', async ({
  page,
}) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto('/thiet-bi');
  const f = page.getByTestId('arm-follower');
  await f.getByRole('radio', { name: 'Faibot M1 bản gọn' }).check();
  await f.getByTestId('m1lite-station').getByRole('radio', { name: 'Trạm bàn' }).check();
  await f.getByRole('button', { name: /^Kết nối tay follower Faibot M1 bản gọn/ }).click();
  await expect(f.getByTestId('arm-follower-status')).toContainText('Đã kết nối');
  await expect(f.getByTestId('servo-table').locator('tbody tr')).toHaveCount(12);
  await expect(f.getByTestId('servo-table').locator('tr[data-servo="lift_axis"]')).toHaveCount(0);
  await expect(f).toContainText('faibot_m1_lite_tram_ban');
  await f.getByRole('button', { name: 'Dùng calibration mẫu' }).click();
  await expect(f.getByTestId('arm-follower-status')).toContainText('Sẵn sàng');
  for (const name of ['forward', 'wrist_left', 'wrist_right']) {
    await page.getByRole('combobox', { name: 'Tên', exact: true }).selectOption(name);
    await page.getByRole('combobox', { name: 'Nguồn camera' }).selectOption('fake');
    await page.getByRole('button', { name: 'Thêm camera' }).click();
    await expect(page.getByTestId(`camera-${name}`)).toBeVisible();
  }

  await goScreen(page, 'Teleop');
  await expect(page.getByTestId('base-state')).toHaveCount(0);
  await expect(page.getByTestId('lift-state')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Về gốc lift' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Bắt đầu teleop' }).click();
  await expect(page.getByTestId('session-status')).toContainText('Đang teleop');
  const before = await num(page, 'follower-arm_left_shoulder_pan', 0);
  await page.keyboard.down('2');
  await expect
    .poll(() => num(page, 'follower-arm_left_shoulder_pan', 0))
    .toBeGreaterThan(before + 3);
  await page.keyboard.up('2');
  await a11y(page, 'm1lite-tram-ban-teleop-1280');
  await page.getByRole('button', { name: 'Dừng teleop' }).click();
  await expect(page.getByTestId('session-status')).toContainText('Rảnh');

  await goScreen(page, 'Ghi dữ liệu');
  await page.getByLabel('Tên dataset trên Hugging Face').fill('lab-robot/m1lite-tram-ban-gia');
  await page.getByRole('button', { name: 'Mở dataset' }).click();
  await expect(page.getByTestId('record-phase')).toHaveAttribute('data-phase', 'ready');
  await expect(page.getByTestId('record-m1lite-note')).toContainText('12 chiều');
  await expect(page.getByTestId('record-m1lite-note')).toContainText('faibot_m1_lite_tram_ban');
  await page.getByRole('button', { name: 'Bắt đầu teleop' }).click();
  await expect(page.getByTestId('session-status')).toContainText('Đang teleop');
  await expect(page.getByTestId('record-lift-block')).toHaveCount(0);
  await recordEpisode(page, 'Gắp khối trên bàn', 10);
  await page.getByRole('button', { name: 'Dừng và lưu' }).click();
  await expect(page.getByTestId('record-saved')).toContainText('1 episode', { timeout: 60_000 });
});

test('ML.10 di động lift khoá (bản giả): lift-state locked, nút Ghi bấm được, ghi 1 episode', async ({
  page,
}) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1280, height: 900 });
  await useVariant(page, { layout: 'single', base: false, liftLocked: true });
  await connectLite(page, 16);
  const f = page.getByTestId('arm-follower');
  await f.getByRole('button', { name: 'Dùng calibration mẫu' }).click();
  await expect(f.getByTestId('arm-follower-status')).toContainText('Sẵn sàng');
  for (const name of ['forward', 'wrist_left', 'wrist_right']) {
    await page.getByRole('combobox', { name: 'Tên', exact: true }).selectOption(name);
    await page.getByRole('combobox', { name: 'Nguồn camera' }).selectOption('fake');
    await page.getByRole('button', { name: 'Thêm camera' }).click();
    await expect(page.getByTestId(`camera-${name}`)).toBeVisible();
  }

  await goScreen(page, 'Teleop');
  await expect(page.getByTestId('lift-state')).toHaveAttribute('data-lift', 'locked');
  await expect(page.getByRole('button', { name: 'Về gốc lift' })).toHaveCount(0);

  await goScreen(page, 'Ghi dữ liệu');
  await page.getByLabel('Tên dataset trên Hugging Face').fill('lab-robot/m1lite-lift-khoa');
  await page.getByRole('button', { name: 'Mở dataset' }).click();
  await expect(page.getByTestId('record-phase')).toHaveAttribute('data-phase', 'ready');
  await expect(page.getByTestId('record-m1lite-note')).toContainText('16 chiều');
  await page.getByRole('button', { name: 'Bắt đầu teleop' }).click();
  await expect(page.getByTestId('session-status')).toContainText('Đang teleop');
  // Lift khoá không chặn ghi: không có khối chặn, nút Ghi bấm được.
  await expect(page.getByTestId('record-lift-block')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Ghi episode' })).toBeEnabled();
  await recordEpisode(page, 'Gắp khối, lift khoá', 10);
  await page.getByRole('button', { name: 'Dừng và lưu' }).click();
  await expect(page.getByTestId('record-saved')).toContainText('1 episode', { timeout: 60_000 });
});
