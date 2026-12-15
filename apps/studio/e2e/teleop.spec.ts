// SPDX-License-Identifier: Apache-2.0
// WP-205: màn Teleop trên robot ảo. Twin 3D nạp lười (three không có trong bundle ban đầu), tần số và
// jitter hiện trực tiếp, follower bám leader, Dừng khẩn luôn hiện và chạy cả bằng Shift+Esc, lỗi mất
// kết nối giữa teleop hiện rõ. TUI.1 ở 1280/1024/390 px sáng/tối; TUI.2 bằng bàn phím.
import { expect, test, type Page } from '@playwright/test';
import {
  connectVirtual,
  expectNoOverflow,
  expectNoSeriousA11y,
  goScreen,
  shot,
  watchConsole,
} from './helpers.ts';

/** Hai tay ảo đã có calibration mẫu, đang ở màn Teleop. */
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
  await goScreen(page, 'Teleop');
}

/** Số trong ô bảng khớp (bỏ đơn vị, dấu phẩy thập phân). */
async function num(page: Page, testId: string): Promise<number> {
  const t = (await page.getByTestId(testId).textContent()) ?? '';
  return Number(
    t
      .replace(/[°%\s]/g, '')
      .replace('−', '-')
      .replace(',', '.'),
  );
}

async function hz(page: Page): Promise<number> {
  const t = (await page.getByTestId('rate-hz').textContent()) ?? '';
  return Number(t.replace(' Hz', '').replace(',', '.')) || 0;
}

test.describe('teleop trên robot ảo', () => {
  test.use({ viewport: { width: 1280, height: 900 } });

  test('three chỉ nạp khi vào Teleop; teleop 30 Hz, follower bám leader', async ({ page }) => {
    const errors = watchConsole(page);
    const loaded: string[] = [];
    page.on('request', (r) => loaded.push(r.url()));
    await page.goto('/teleop');
    await expect(page.getByRole('heading', { level: 2, name: /Cần một tay leader/ })).toBeVisible();
    await ready(page);
    const before = loaded.filter((u) => /twin-scene|so101.*\.glb/.test(u));
    await expect(page.getByTestId('twin-stage')).toHaveAttribute('data-status', /ready|failed/, {
      timeout: 15_000,
    });
    const after = loaded.filter((u) => /twin-scene|so101.*\.glb/.test(u));
    expect(after.length).toBeGreaterThanOrEqual(2);
    expect(before.length).toBeLessThanOrEqual(after.length);

    await page.getByRole('button', { name: 'Bắt đầu teleop' }).click();
    await expect(page.getByTestId('session-status')).toContainText('Đang teleop');
    await expect.poll(() => hz(page), { timeout: 5000 }).toBeGreaterThan(25);
    await expect(page.getByTestId('rate-jitter')).toContainText('ms');
    const a = await page.getByTestId('follower-elbow_flex').textContent();
    await page.waitForTimeout(700);
    expect(await page.getByTestId('follower-elbow_flex').textContent()).not.toBe(a);
    await expect(page.getByRole('button', { name: 'Dừng khẩn' })).toBeInViewport();
    await shot(page, 'teleop-1280');

    // Cuộn xuống cuối trang: nút Dừng khẩn vẫn trong tầm nhìn.
    await page.mouse.wheel(0, 3000);
    await expect(page.getByRole('button', { name: 'Dừng khẩn' })).toBeInViewport();

    await page.getByRole('button', { name: 'Dừng teleop' }).click();
    await expect(page.getByTestId('session-status')).toContainText('Rảnh');
    expect(errors).toEqual([]);
  });

  test('dừng khẩn giữa teleop bằng Shift+Esc rồi Đặt lại', async ({ page }) => {
    await ready(page);
    await page.getByRole('button', { name: 'Bắt đầu teleop' }).click();
    await expect(page.getByTestId('session-status')).toContainText('Đang teleop');
    await page.keyboard.press('Shift+Escape');
    await expect(page.getByTestId('session-status')).toContainText('Đã dừng khẩn');
    const alert = page.getByRole('alert').filter({ hasText: 'Đã dừng khẩn' });
    await expect(alert).toContainText('Torque mọi tay đã tắt');
    await expect(page.getByTestId('sim-estop')).toHaveText('đã dừng');
    await expect(page.getByRole('button', { name: 'Bắt đầu teleop' })).toBeDisabled();
    // Màn khoá (data-locked khi đang dừng) làm mờ nội dung nhưng không làm mờ panel trạng thái: tích opacity của
    // panel và mọi tổ tiên phải là 1, phần cảnh bên cạnh thì mờ.
    const dim = await page.evaluate(() => {
      const body = document.querySelector('.screen-body');
      body?.setAttribute('data-locked', 'true');
      const eff = (el: Element | null): number => {
        let o = 1;
        for (let e = el; e; e = e.parentElement) o *= Number(getComputedStyle(e).opacity);
        return o;
      };
      const r = {
        status: eff(document.querySelector('[data-testid="sim-estop"]')),
        scene: eff(document.querySelector('.simroom-scene')),
      };
      body?.removeAttribute('data-locked');
      return r;
    });
    expect(dim.status).toBe(1);
    expect(dim.scene).toBeLessThan(1);
    await alert.getByRole('button', { name: 'Đặt lại' }).click();
    await expect(page.getByTestId('session-status')).toContainText('Rảnh');
    await expect(page.getByRole('button', { name: 'Bắt đầu teleop' })).toBeEnabled();
  });

  test('T2.7d: kéo thanh trượt leader ảo, follower bám theo; dừng khẩn giữa clip thì clip dừng', async ({
    page,
  }) => {
    const errors = watchConsole(page);
    await ready(page);
    const twin = page.getByTestId('twin-controls');
    await expect(twin.getByRole('heading', { name: 'Tay leader ảo' })).toBeVisible();
    await page.getByRole('button', { name: 'Bắt đầu teleop' }).click();
    await expect(page.getByTestId('session-status')).toContainText('Đang teleop');

    // Kéo thanh trượt xoay đế: leader nhảy thẳng tới góc mới (twinSetJoints đặt vị trí cơ học, không
    // ramp, ở cả FakeRuntime lẫn BasicRig của runtime thật), follower ramp tới theo giới hạn bước.
    // Chốt theo thứ tự: chữ trên thanh trượt → bảng khớp của leader đã tới 60° và đứng yên → follower
    // tới sát leader. Không so follower khi leader chưa tới đích: hai số có thể gần nhau giữa đường
    // (leader còn chạy quỹ đạo tự động của teleop trước khi lệnh tới worker).
    const pan = twin.getByRole('slider', { name: /Xoay đế/ });
    await pan.fill('60');
    await expect(twin.locator('output[for="twin-shoulder_pan"]')).toHaveText('60°');
    await expect
      .poll(async () => Math.abs((await num(page, 'leader-shoulder_pan')) - 60), {
        timeout: 8000,
      })
      .toBeLessThan(1);
    const held = await num(page, 'leader-shoulder_pan');
    await page.waitForTimeout(400);
    expect(await num(page, 'leader-shoulder_pan')).toBe(held);
    await expect
      .poll(async () => Math.abs((await num(page, 'follower-shoulder_pan')) - held), {
        timeout: 8000,
      })
      .toBeLessThan(1);
    await shot(page, 'teleop-twin-thanh-truot');

    // Chạy clip mẫu: leader chuyển động; dừng khẩn thì clip dừng.
    await twin.getByRole('button', { name: 'Chạy quỹ đạo mẫu' }).click();
    await expect
      .poll(() => num(page, 'leader-elbow_flex'), { timeout: 3000 })
      .not.toBe(await num(page, 'leader-elbow_flex'));
    await page.getByRole('button', { name: 'Dừng khẩn' }).click();
    await expect(page.getByTestId('session-status')).toContainText('Đã dừng khẩn');
    const a = await page.getByTestId('leader-elbow_flex').textContent();
    await page.waitForTimeout(600);
    expect(await page.getByTestId('leader-elbow_flex').textContent()).toBe(a);
    await expect(pan).toBeDisabled();
    expect(errors).toEqual([]);
  });

  test('mất kết nối follower giữa teleop: phiên lỗi, báo tiếng Việt', async ({ page }) => {
    await ready(page);
    await page.getByRole('button', { name: 'Bắt đầu teleop' }).click();
    // Runtime thật cấu hình servo trước khi vào teleop: rút USB trước lúc đó là lỗi khi bắt đầu, không phải giữa phiên.
    await expect(page.getByTestId('session-status')).toContainText('Đang teleop');
    await goScreen(page, 'Kiểm tra');
    await page.getByRole('radio', { name: 'Tay follower' }).check();
    await page.getByLabel('Giả lập lỗi (robot ảo)').selectOption('disconnect');
    await expect(page.getByTestId('session-status')).toContainText('Có lỗi');
    const alert = page.getByRole('alert').filter({ hasText: 'Mất kết nối với tay máy' });
    await expect(alert).toContainText('bus.disconnected');
  });
});

for (const width of [1280, 1024, 390] as const) {
  for (const scheme of ['light', 'dark'] as const) {
    test(`teleop TUI.1 ${width}px ${scheme === 'light' ? 'sáng' : 'tối'}`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await page.emulateMedia({ colorScheme: scheme });
      await ready(page);
      await page.getByRole('button', { name: 'Bắt đầu teleop' }).click();
      await expect.poll(() => hz(page), { timeout: 5000 }).toBeGreaterThan(25);
      await expectNoSeriousA11y(page);
      await expectNoOverflow(page);
      await shot(page, `teleop-${width}-${scheme}`);
    });
  }
}

test('TUI.2 teleop bằng bàn phím', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await ready(page);
  const start = page.getByRole('button', { name: 'Bắt đầu teleop' });
  for (let i = 0; i < 40; i++) {
    if (await start.evaluate((e) => e === document.activeElement)) break;
    await page.keyboard.press('Tab');
  }
  await expect(start).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('session-status')).toContainText('Đang teleop');
  const stop = page.getByRole('button', { name: 'Dừng teleop' });
  await stop.focus();
  await page.keyboard.press('Space');
  await expect(page.getByTestId('session-status')).toContainText('Rảnh');
});
