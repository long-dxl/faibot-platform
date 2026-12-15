// SPDX-License-Identifier: Apache-2.0
// ML.10 (bản build thường): Faibot M1 bản gọn trên runtime THẬT (`@faibotic/runtime/worker`, plugin `faibot_m1_lite`,
// VirtualM1Lite trên hai bus ảo), cấu hình test của sim bật bằng sessionStorage `studio-e2e-m1lite-sim` = 1 (đế và lift
// khai theo số giả của gói sim). Kết nối → calibrate (robot ảo tự quét) → teleop không leader: jog tay, lift về gốc rồi
// nâng → dừng khẩn khi đang giữ phím đòi thả phím → ghi 3 camera → mở lại. Lỗi giả lift kẹt qua `simM1LiteFault`.
// Đế chạy (động học đế của plugin trên VirtualM1Lite) và 6 đường deadman: keyup, blur, tab ẩn, thả LB, rút gamepad, mất keyup.
// axe sạch, 1280 và 390 px, sáng và tối.
import { expect, test, type Page } from '@playwright/test';
import { expectNoOverflow, expectNoSeriousA11y, goScreen, recordEpisode, shot } from './helpers.ts';

async function simConfig(page: Page): Promise<void> {
  await page.addInitScript(() => sessionStorage.setItem('studio-e2e-m1lite-sim', '1'));
}

async function connectLite(page: Page): Promise<void> {
  await page.goto('/thiet-bi');
  const f = page.getByTestId('arm-follower');
  await f.getByRole('radio', { name: 'Faibot M1 bản gọn' }).check();
  await f.getByRole('button', { name: /^Kết nối tay follower Faibot M1 bản gọn/ }).click();
  await expect(f.getByTestId('arm-follower-status')).toContainText('Đã kết nối');
  await expect(f.getByTestId('servo-table').locator('tbody tr')).toHaveCount(16);
}

const num = async (page: Page, testId: string, fallback: number): Promise<number> => {
  const v = await page.getByTestId(testId).getAttribute('data-value');
  return v === null ? fallback : Number(v);
};

async function a11y(page: Page, name: string) {
  await expectNoSeriousA11y(page);
  await expectNoOverflow(page);
  await shot(page, name);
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
      window as unknown as { __pad: { connected: boolean; buttons: boolean[]; axes: number[] } }
    ).__pad;
    if (p.connected !== undefined) {
      s.connected = p.connected;
      window.dispatchEvent(new Event(p.connected ? 'gamepadconnected' : 'gamepaddisconnected'));
    }
    if (p.lb !== undefined) s.buttons[4] = p.lb;
    if (p.y !== undefined) s.axes[1] = p.y;
  }, patch);
}

async function setHidden(page: Page, hidden: boolean) {
  await page.evaluate((h) => {
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => (h ? 'hidden' : 'visible'),
    });
    document.dispatchEvent(new Event('visibilitychange'));
  }, hidden);
}

/** Vận tốc đế đo lại từ bánh (runtime thật): `x.vel` của follower. */
const vx = async (page: Page): Promise<number> =>
  Number((await page.getByTestId('base-velocity').getAttribute('data-x')) ?? 0);

async function expectBaseMoving(page: Page): Promise<void> {
  await expect.poll(() => vx(page), { timeout: 5000 }).toBeGreaterThan(0.01);
}

async function expectBaseStopped(page: Page, timeout = 2000): Promise<void> {
  await expect.poll(async () => Math.abs(await vx(page)) < 0.005, { timeout }).toBe(true);
}

async function homeLift(page: Page) {
  await page.getByRole('button', { name: 'Về gốc lift' }).first().click();
  await expect(page.getByTestId('lift-state')).toHaveAttribute('data-lift', 'ready', {
    timeout: 30_000,
  });
}

for (const width of [1280, 390] as const) {
  for (const scheme of ['light', 'dark'] as const) {
    test(`ML.10 thật ${width}px ${scheme}: nối, leader thứ hai, teleop không leader, jog, lift, dừng khẩn đòi thả`, async ({
      page,
    }) => {
      test.setTimeout(120_000);
      await page.setViewportSize({ width, height: 900 });
      await page.emulateMedia({ colorScheme: scheme });
      await simConfig(page);
      await connectLite(page);
      const table = page.getByTestId('servo-table');
      await expect(table.locator('tr[data-kind="aux"]')).toHaveCount(3);
      await expect(page.getByTestId('second-leader')).toBeVisible();
      await expect(page.getByTestId('second-leader-status')).toContainText('Chưa nối');
      await a11y(page, `m1lite-real-thiet-bi-${width}-${scheme}`);

      // Leader thứ hai: calibrate theo vai trò leader rồi lưu làm leader_b, nối kèm file.
      const l = page.getByTestId('arm-leader');
      await l.getByRole('button', { name: /^Kết nối/ }).click();
      await l.getByRole('button', { name: 'Dùng calibration mẫu' }).click();
      await expect(l.getByTestId('arm-leader-status')).toContainText('Sẵn sàng');
      const card = page.getByTestId('second-leader');
      await card.getByRole('button', { name: 'Lưu làm leader thứ hai' }).click();
      await expect(card.getByTestId('second-leader-file')).toContainText('đã có trên máy');
      await card.getByRole('button', { name: 'Nối leader thứ hai' }).click();
      await expect(page.getByTestId('second-leader-status')).toContainText('Đã nối');
      await a11y(page, `m1lite-real-leader2-${width}-${scheme}`);

      const f = page.getByTestId('arm-follower');
      await f.getByRole('button', { name: 'Dùng calibration mẫu' }).click();
      await expect(f.getByTestId('arm-follower-status')).toContainText('Sẵn sàng');

      await goScreen(page, 'Teleop');
      await expect(page.getByTestId('m1lite-twin-placeholder')).toBeVisible();
      // Hai leader: chọn được (không còn bị chặn vì thiếu leader thứ hai).
      await page.getByRole('radio', { name: 'Hai leader' }).check();
      await expect(page.getByTestId('m1lite-mode-blocked')).toHaveCount(0);
      await page.getByRole('radio', { name: 'Không leader' }).check();
      await page.getByRole('button', { name: 'Bắt đầu teleop' }).click();
      await expect(page.getByTestId('session-status')).toContainText('Đang teleop');

      // Jog: giữ phím 2 thì pan trái tăng.
      const before = await num(page, 'follower-arm_left_shoulder_pan', 0);
      await page.keyboard.down('2');
      await expect
        .poll(() => num(page, 'follower-arm_left_shoulder_pan', 0), { timeout: 5000 })
        .toBeGreaterThan(before + 3);
      await page.keyboard.up('2');

      // Lift: chưa về gốc; về gốc rồi giữ u để nâng, giữ j để hạ.
      await expect(page.getByTestId('lift-state')).toHaveAttribute('data-lift', 'not_homed');
      await homeLift(page);
      const h0 = await num(page, 'follower-lift_axis', 0);
      await page.keyboard.down('u');
      await expect
        .poll(() => num(page, 'follower-lift_axis', 0), { timeout: 5000 })
        .toBeGreaterThan(h0 + 20);
      await page.keyboard.up('u');
      const h1 = await num(page, 'follower-lift_axis', 0);
      await page.keyboard.down('j');
      await expect
        .poll(() => num(page, 'follower-lift_axis', 0), { timeout: 5000 })
        .toBeLessThan(h1 - 10);
      await page.keyboard.up('j');
      await a11y(page, `m1lite-real-teleop-${width}-${scheme}`);

      // Dừng khẩn khi đang giữ phím: đòi thả phím; thả rồi mới hết nhắc.
      await page.keyboard.down('u');
      await page.getByRole('button', { name: 'Dừng khẩn' }).click();
      await expect(page.getByTestId('session-status')).toContainText('Đã dừng khẩn');
      await expect(page.getByTestId('motion-release')).toBeVisible();
      await a11y(page, `m1lite-real-dung-khan-${width}-${scheme}`);
      await page.keyboard.up('u');
      await expect(page.getByTestId('motion-release')).toHaveCount(0);
      // Sau dừng khẩn lift mất gốc.
      await expect(page.getByTestId('lift-state')).toHaveAttribute('data-lift', 'not_homed');
    });
  }
}

test('ML.10 thật 1280: calibrate 2 tay, lift kẹt báo lỗi, ghi 3 camera, mở lại', async ({
  page,
}) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1280, height: 900 });
  await simConfig(page);
  await connectLite(page);
  for (const name of ['forward', 'wrist_left', 'wrist_right']) {
    await page.getByRole('combobox', { name: 'Tên', exact: true }).selectOption(name);
    // Camera USB (thiết bị giả của Chrome, 640×480): meta dataset bản gọn kiểm kích thước 640×480 của bộ 3 camera.
    await page.getByRole('combobox', { name: 'Nguồn camera' }).selectOption('usb');
    await page.getByRole('button', { name: 'Thêm camera' }).click();
    await expect(page.getByTestId(`camera-${name}`)).toBeVisible();
  }

  // Calibrate kiểu SO-101 trên robot ảo thật: robot ảo tự quét khi ghi biên độ.
  await goScreen(page, 'Calibrate');
  await page.getByRole('button', { name: 'Bắt đầu calibrate' }).click();
  await expect(page.getByText('Đỡ hai tay, tắt lực giữ').first()).toBeVisible();
  await page.getByRole('button', { name: 'Đã đỡ hai tay, bắt đầu' }).click();
  await page.getByRole('button', { name: 'Đã đặt giữa hai tay, ghi vị trí' }).click();
  await page.getByRole('button', { name: 'Bắt đầu ghi' }).click();
  const live = page.getByTestId('range-table');
  await expect(live.locator('tbody tr[data-motor]')).toHaveCount(10);
  await page.waitForTimeout(6000);
  await page.getByRole('button', { name: 'Dừng ghi' }).click();
  await page.getByRole('button', { name: 'Lưu calibration' }).click();
  await expect(page.getByRole('heading', { level: 2, name: 'Kết quả calibrate' })).toBeVisible();
  const file = await page.evaluate(() =>
    localStorage.getItem('faibotic.calibration/robots/faibot_m1_lite/follower_a.json'),
  );
  const cal = JSON.parse(file ?? '{}') as Record<string, { range_min: number; range_max: number }>;
  expect(Object.keys(cal)).toHaveLength(15);
  expect(cal['base_left_wheel']).toMatchObject({ range_min: 0, range_max: 4095 });

  // Lỗi giả lift kẹt (simM1LiteFault): về gốc báo hết giờ bằng câu tiếng Việt; gỡ lỗi thì về gốc được.
  await goScreen(page, 'Kiểm tra');
  await page
    .getByRole('combobox', { name: 'Giả lập lỗi (robot ảo)' })
    .selectOption('lite:lift_stall');
  await goScreen(page, 'Teleop');
  // Ngoài phiên nút về gốc khoá kèm lời nhắc (runtime chỉ đọc lift trong phiên).
  await expect(page.getByRole('button', { name: 'Về gốc lift' })).toBeDisabled();
  await expect(page.getByTestId('lift-home-hint')).toBeVisible();
  await page.getByRole('button', { name: 'Bắt đầu teleop' }).click();
  await expect(page.getByTestId('session-status')).toContainText('Đang teleop');
  await page.getByRole('button', { name: 'Về gốc lift' }).click();
  // Lift kẹt: về gốc chạy rồi hết hạn, lift quay về "chưa về gốc" (không bao giờ "đã về gốc"). Banner chỉ giữ lỗi mới
  // nhất (máy bận có thể đè bằng runtime.throttled) nên kiểm theo trạng thái lift, mã lỗi chỉ kiểm mềm.
  const liftState = page.getByTestId('lift-state');
  await expect(liftState).toHaveAttribute('data-lift', 'homing');
  await expect(liftState).toHaveAttribute('data-lift', 'not_homed', { timeout: 40_000 });
  expect
    .soft(
      await page.locator('[data-code="hal.lift_homing_timeout"]').count(),
      'banner về gốc hết giờ',
    )
    .toBeGreaterThan(0);
  await a11y(page, 'm1lite-real-lift-ket-1280');
  const reset = page.getByRole('alert').getByRole('button', { name: 'Đặt lại' });
  if ((await reset.count()) > 0) await reset.first().click();
  else await page.getByRole('button', { name: 'Dừng teleop' }).click();
  await expect(page.getByTestId('session-status')).toContainText('Rảnh');
  await goScreen(page, 'Kiểm tra');
  await page.getByRole('combobox', { name: 'Giả lập lỗi (robot ảo)' }).selectOption('none');

  // Ghi 3 camera: chặn khi lift chưa về gốc, về gốc ngay trên màn Ghi rồi ghi.
  await goScreen(page, 'Ghi dữ liệu');
  for (const name of ['forward', 'wrist_left', 'wrist_right']) {
    await expect(page.getByTestId(`record-camera-size-${name}`)).toHaveText('640×480', {
      timeout: 15_000,
    });
  }
  await page.getByLabel('Tên dataset trên Hugging Face').fill('lab-robot/m1lite-ml10-that');
  await page.getByRole('button', { name: 'Mở dataset' }).click();
  await expect(page.getByTestId('record-phase')).toHaveAttribute('data-phase', 'ready');
  await expect(page.getByTestId('record-m1lite-note')).toContainText('16 chiều');
  await page.getByRole('button', { name: 'Bắt đầu teleop' }).click();
  await expect(page.getByTestId('session-status')).toContainText('Đang teleop');
  const block = page.getByTestId('record-lift-block');
  await expect(block).toContainText('Lift chưa về gốc');
  await expect(page.getByRole('button', { name: 'Ghi episode' })).toBeDisabled();
  await block.getByRole('button', { name: 'Về gốc lift' }).click();
  await expect(block).toHaveCount(0, { timeout: 30_000 });
  await recordEpisode(page, 'Nâng lift rồi gắp khối', 20);
  await page.keyboard.down('2');
  await page.waitForTimeout(500);
  await page.keyboard.up('2');
  await page.getByRole('button', { name: 'Dừng và lưu' }).click();
  await expect(page.getByTestId('record-saved')).toContainText('1 episode', { timeout: 60_000 });
  await expect(page.locator('dd', { hasText: /^forward, wrist_left, wrist_right$/ })).toBeVisible();
  await a11y(page, 'm1lite-real-ghi-1280');

  // Mở lại Platform: calibration trên máy dùng lại, lift về chưa về gốc.
  await page.reload();
  await connectLite(page);
  // Tải lại là worker mới, robot ảo mới (servo giá trị xuất xưởng): file trên máy lệch servo nên Platform luôn hỏi.
  // Lời hỏi hiện sau khi đọc servo xong: chờ nó, không kiểm ngay (lần trước kiểm ngay nên bỏ lỡ).
  const prompt = page.getByRole('button', { name: 'Ghi file xuống servo' });
  await expect(prompt).toBeVisible({ timeout: 15_000 });
  await prompt.click();
  await expect(page.getByTestId('arm-follower-status')).toContainText('Sẵn sàng');
  await goScreen(page, 'Teleop');
  await expect(page.getByTestId('lift-state')).toHaveAttribute('data-lift', 'not_homed');
});

test.describe('ML.10 thật: đế chạy (cấu hình test có trần)', () => {
  test.setTimeout(180_000);

  test('đế chạy khi giữ; 6 đường deadman làm đế dừng; dừng khẩn dừng bánh và đòi thả', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await simConfig(page);
    await fakeGamepad(page);
    await connectLite(page);
    const f = page.getByTestId('arm-follower');
    await f.getByRole('button', { name: 'Dùng calibration mẫu' }).click();
    await expect(f.getByTestId('arm-follower-status')).toContainText('Sẵn sàng');
    await goScreen(page, 'Teleop');
    await page.getByRole('button', { name: 'Bắt đầu teleop' }).click();
    await expect(page.getByTestId('session-status')).toContainText('Đang teleop');
    const base = page.getByTestId('base-state');
    await expect(base).toHaveAttribute('data-locked', 'lift_not_homed');
    await homeLift(page);
    await expect(base).toHaveAttribute('data-locked', 'no', { timeout: 5000 });
    await a11y(page, 'm1lite-real-de-mo-1280');

    // 1. keyup
    await page.keyboard.down('w');
    await expectBaseMoving(page);
    await page.keyboard.up('w');
    await expectBaseStopped(page);
    // 2. blur
    await page.keyboard.down('w');
    await expectBaseMoving(page);
    await page.evaluate(() => window.dispatchEvent(new Event('blur')));
    await expectBaseStopped(page);
    await page.keyboard.up('w');
    // 3. tab ẩn
    await page.keyboard.down('w');
    await expectBaseMoving(page);
    await setHidden(page, true);
    await expectBaseStopped(page);
    await setHidden(page, false);
    await page.keyboard.up('w');
    // 4. thả nút deadman gamepad, 5. rút gamepad
    await pad(page, { connected: true, lb: true, y: -1 });
    await expectBaseMoving(page);
    await pad(page, { lb: false });
    await expectBaseStopped(page);
    await pad(page, { lb: true });
    await expectBaseMoving(page);
    await pad(page, { connected: false });
    await expectBaseStopped(page);
    await pad(page, { lb: false, y: 0 });
    // 4b. cửa sổ mất focus khi gamepad đang giữ (tab vẫn hiện): poll gamepad không được lái lại.
    await pad(page, { connected: true, lb: true, y: -1 });
    await expectBaseMoving(page);
    await page.evaluate(() => {
      Object.defineProperty(document, 'hasFocus', { configurable: true, value: () => false });
      window.dispatchEvent(new Event('blur'));
    });
    await expectBaseStopped(page);
    await page.waitForTimeout(400);
    await expectBaseStopped(page);
    await page.evaluate(() => {
      delete (document as { hasFocus?: unknown }).hasFocus;
    });
    await pad(page, { connected: false, lb: false, y: 0 });
    // 6. mất keyup: trang treo khi đang giữ, không còn lệnh gửi lại; watchdog của runtime cho đế phanh.
    await page.keyboard.down('w');
    await expectBaseMoving(page);
    await page.evaluate(() => {
      const t = performance.now();
      while (performance.now() - t < 800) {
        // Treo main thread.
      }
    });
    await expectBaseStopped(page);
    await page.keyboard.up('w');

    // Dừng khẩn khi đang giữ: bánh dừng, đòi thả phím.
    await page.keyboard.down('w');
    await expectBaseMoving(page);
    await page.getByRole('button', { name: 'Dừng khẩn' }).click();
    await expect(page.getByTestId('session-status')).toContainText('Đã dừng khẩn');
    // Sau dừng khẩn runtime ngừng phát số đọc: màn hiện "Đã dừng", không giữ vận tốc cũ; đế khoá. Lệnh bánh về 0 sau
    // gói tắt torque được runtime test m1lite.base.rt.estop chứng minh.
    await expect(page.getByTestId('base-velocity')).toHaveAttribute('data-stale', 'yes');
    await expectBaseStopped(page);
    await expect(page.getByTestId('base-state')).not.toHaveAttribute('data-locked', 'no');
    await expect(page.getByTestId('motion-release')).toBeVisible();
    await page.keyboard.up('w');
    await expect(page.getByTestId('motion-release')).toHaveCount(0);
  });
});
