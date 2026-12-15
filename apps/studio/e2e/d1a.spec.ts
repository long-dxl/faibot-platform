// SPDX-License-Identifier: Apache-2.0
// Mốc D1a (WP-U02a), một phiên liền trên robot ảo: kết nối hai tay → kiểm tra servo → calibrate follower và
// leader đủ bước → teleop 30 Hz → Dừng khẩn (thấy "Đang dừng" rồi "Đã dừng khẩn", torque cả hai tay tắt) →
// Đặt lại → rút USB ảo giữa teleop: lỗi trong ≤ 200 ms, câu tiếng Việt → dừng khẩn chưa xác nhận: không
// hiện "đã dừng". Chạy được trên runtime thật và bản giả (`VITE_STUDIO_RUNTIME=fake`).
// D1A_TELEOP_S đổi thời gian teleop (mặc định 60 s).
import { expect, test, type Page } from '@playwright/test';
import { expectNoSeriousA11y, goScreen, shot, watchConsole } from './helpers.ts';

const TELEOP_S = Number(process.env['D1A_TELEOP_S'] ?? 60);
const MOTORS = [
  'shoulder_pan',
  'shoulder_lift',
  'elbow_flex',
  'wrist_flex',
  'wrist_roll',
  'gripper',
] as const;

/** Ghi chữ của ô trạng thái phiên kèm mốc thời gian trang, để thấy cả trạng thái chỉ kéo dài vài chục ms. */
async function recordStatus(page: Page): Promise<() => Promise<{ t: number; s: string }[]>> {
  await page.evaluate(() => {
    const el = document.querySelector('[data-testid="session-status"]')!;
    const w = window as unknown as { __st: { t: number; s: string }[] };
    w.__st = [{ t: performance.now(), s: el.textContent ?? '' }];
    new MutationObserver(() => {
      const s = el.textContent ?? '';
      if (w.__st.at(-1)?.s !== s) w.__st.push({ t: performance.now(), s });
    }).observe(el, { subtree: true, childList: true, characterData: true });
  });
  return () =>
    page.evaluate(() => (window as unknown as { __st: { t: number; s: string }[] }).__st);
}

async function num(page: Page, testId: string): Promise<number> {
  const t = (await page.getByTestId(testId).textContent()) ?? '';
  return Number(
    t
      .replace('−', '-')
      .replace(/[^\d,.-]/g, '')
      .replace(',', '.'),
  );
}

async function spanOf(page: Page, motor: string): Promise<number> {
  const min = Number(await page.getByTestId(`min-${motor}`).first().textContent());
  const max = Number(await page.getByTestId(`max-${motor}`).first().textContent());
  return max - min;
}

/** Calibrate đủ bước cho tay đang chọn, không giả định số bước; trả file LeRobot tải về. */
async function calibrate(page: Page): Promise<Record<string, Record<string, number>>> {
  await page.getByRole('button', { name: 'Bắt đầu calibrate' }).click();
  const card = page.locator('.step-card');
  for (let i = 0; i < 6; i++) {
    const record = card.getByRole('button', { name: 'Bắt đầu ghi' });
    if (await record.isVisible()) break;
    const heading = await card.getByRole('heading', { level: 2 }).textContent();
    await card.locator('.btn-primary').click();
    await expect(card.getByRole('heading', { level: 2 })).not.toHaveText(heading ?? '');
  }
  await card.getByRole('button', { name: 'Bắt đầu ghi' }).click();
  // Runtime thật quét lần lượt từng khớp (khoảng 3 s mỗi khớp): chờ khớp cuối có biên độ.
  for (const m of MOTORS.filter((x) => x !== 'wrist_roll')) {
    await expect.poll(() => spanOf(page, m), { timeout: 30_000 }).toBeGreaterThan(300);
  }
  // Ghi thêm cho khớp chạm hết hai biên; dừng sớm thì biên hẹp, lớp an toàn kẹp follower (lệch thật, không lỗi).
  await page.waitForTimeout(4000);
  await page.getByRole('button', { name: 'Dừng ghi' }).click();
  await page.getByRole('button', { name: 'Lưu calibration' }).click();
  await expect(page.getByRole('heading', { level: 2, name: 'Kết quả calibrate' })).toBeVisible();
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: /^Tải file .*\.json$/ }).click(),
  ]);
  const fs = await import('node:fs/promises');
  const text = await fs.readFile(await download.path(), 'utf8');
  await page.getByRole('button', { name: 'Xong' }).click();
  return JSON.parse(text) as Record<string, Record<string, number>>;
}

async function pickRole(page: Page, role: 'leader' | 'follower'): Promise<void> {
  await page
    .getByRole('radio', { name: role === 'leader' ? 'Tay leader' : 'Tay follower' })
    .check();
}

test.use({ viewport: { width: 1280, height: 900 } });

test('D1a: robot ảo từ kết nối tới dừng khẩn, một phiên liền', async ({ page }) => {
  test.setTimeout(120_000 + TELEOP_S * 1000);
  const errors = watchConsole(page);

  // 1. Kết nối hai tay ảo.
  await page.goto('/thiet-bi');
  for (const role of ['leader', 'follower'] as const) {
    const card = page.getByTestId(`arm-${role}`);
    await card.getByRole('button', { name: /^Kết nối/ }).click();
    await expect(card.getByTestId(`arm-${role}-status`)).toContainText(/Đã kết nối|Sẵn sàng/);
  }
  await expect(page.getByTestId('device-chip')).toContainText('2 tay đã kết nối');

  // 2. Kiểm tra servo cả hai tay.
  await goScreen(page, 'Kiểm tra');
  for (const role of ['follower', 'leader'] as const) {
    await pickRole(page, role);
    await page.getByRole('button', { name: 'Quét lại servo' }).click();
    await expect(page.getByTestId('diag-summary')).toHaveText('6/6 servo trả lời bình thường.');
  }

  // 3. Calibrate follower rồi leader, đủ bước; file đúng dạng LeRobot.
  await goScreen(page, 'Calibrate');
  for (const role of ['follower', 'leader'] as const) {
    await pickRole(page, role);
    const cal = await calibrate(page);
    expect(Object.keys(cal)).toEqual([...MOTORS]);
    MOTORS.forEach((m, i) => {
      expect(cal[m]!['id']).toBe(i + 1);
      expect(cal[m]!['range_min']).toBeLessThan(cal[m]!['range_max']!);
    });
    expect(cal['wrist_roll']).toMatchObject({ range_min: 0, range_max: 4095 });
  }

  // 4. Teleop 30 Hz trong TELEOP_S giây: tần số 30 ± 0,3 Hz, follower bám leader.
  await goScreen(page, 'Teleop');
  await page.getByRole('button', { name: 'Bắt đầu teleop' }).click();
  await expect(page.getByTestId('session-status')).toContainText('Đang teleop');
  await expect(page.getByTestId('rate-hz')).toContainText('Hz', { timeout: 5000 });
  await page.waitForTimeout(3000);
  const hz: number[] = [];
  let worstLag = 0;
  const end = Date.now() + Math.max(0, TELEOP_S - 3) * 1000;
  while (Date.now() < end) {
    hz.push(await num(page, 'rate-hz'));
    // Đọc hai cột trong cùng một khung hình, không đọc lệch thời điểm.
    const lag = await page.evaluate((motors) => {
      const v = (id: string) =>
        Number(
          (document.querySelector(`[data-testid="${id}"]`)?.textContent ?? '')
            .replace('−', '-')
            .replace(/[^\d,.-]/g, '')
            .replace(',', '.'),
        );
      return Math.max(...motors.map((m) => Math.abs(v(`leader-${m}`) - v(`follower-${m}`))));
    }, MOTORS);
    worstLag = Math.max(worstLag, lag);
    await page.waitForTimeout(1000);
  }
  await shot(page, 'd1a-teleop');
  console.log(
    `D1a teleop: ${hz.length} mẫu, Hz min ${Math.min(...hz)} max ${Math.max(...hz)} tb ${(hz.reduce((a, b) => a + b, 0) / hz.length).toFixed(2)}, lệch lớn nhất ${worstLag.toFixed(1)}`,
  );
  // Mỗi mẫu là số tick trong cửa sổ khoảng 1 s nên lượng tử ±1 tick; ±0,3 Hz đòi trên trung bình cả lượt.
  const mean = hz.reduce((a, b) => a + b, 0) / hz.length;
  expect(Math.abs(mean - 30)).toBeLessThanOrEqual(0.3 + 1e-9);
  for (const h of hz) expect(Math.abs(h - 30)).toBeLessThanOrEqual(1.5);
  // Follower bám leader: lệch đọc trong cùng khung hình nhỏ hơn 3 lần giới hạn bước mặc định (5 đơn vị/tick).
  expect(worstLag).toBeLessThan(15);

  // 5. Dừng khẩn: "Đang dừng" rồi "Đã dừng khẩn"; torque cả hai tay tắt.
  const states = await recordStatus(page);
  await page.getByRole('button', { name: 'Dừng khẩn' }).click();
  await expect(page.getByTestId('session-status')).toContainText('Đã dừng khẩn');
  const seen = (await states()).map((x) => x.s.replace('Phiên:', '').trim());
  expect(seen.indexOf('Đang dừng')).toBeGreaterThan(-1);
  expect(seen.indexOf('Đang dừng')).toBeLessThan(seen.indexOf('Đã dừng khẩn'));
  await goScreen(page, 'Kiểm tra');
  for (const role of ['leader', 'follower'] as const) {
    await pickRole(page, role);
    await expect(page.getByRole('button', { name: /^Torque:/ })).toHaveText('Torque: Tắt');
  }

  // 6. Đặt lại.
  await page
    .getByRole('alert')
    .filter({ hasText: 'Đã dừng khẩn' })
    .getByRole('button', { name: 'Đặt lại' })
    .click();
  await expect(page.getByTestId('session-status')).toContainText('Rảnh');

  // 7. Rút USB ảo của follower giữa teleop: lỗi trong ≤ 200 ms, câu tiếng Việt.
  await goScreen(page, 'Teleop');
  await page.getByRole('button', { name: 'Bắt đầu teleop' }).click();
  await expect(page.getByTestId('session-status')).toContainText('Đang teleop');
  await goScreen(page, 'Kiểm tra');
  await pickRole(page, 'follower');
  const fault = page.getByLabel('Giả lập lỗi (robot ảo)');
  await fault.evaluate((el) =>
    el.addEventListener(
      'change',
      () => ((window as unknown as { __t0: number }).__t0 = performance.now()),
    ),
  );
  const faultStates = await recordStatus(page);
  await fault.selectOption('disconnect');
  await expect(page.getByTestId('session-status')).toContainText('Có lỗi');
  const t0 = await page.evaluate(() => (window as unknown as { __t0: number }).__t0);
  const tFault = (await faultStates()).find((x) => x.s.includes('Có lỗi'))!.t;
  console.log(`D1a: rút USB ảo tới fault ${(tFault - t0).toFixed(0)} ms`);
  expect(tFault - t0).toBeLessThanOrEqual(200);
  await expect(
    page.getByRole('alert').filter({ hasText: 'Mất kết nối với tay máy' }),
  ).toBeVisible();

  // 8. Dừng khẩn khi follower đã mất kết nối: chưa xác nhận, không hiện "đã dừng".
  const lastStates = await recordStatus(page);
  await page.keyboard.press('Shift+Escape');
  const alert = page.getByTestId('estop-incomplete');
  await expect(alert).toBeVisible();
  await expect(alert).toContainText('Chưa xác nhận tắt được lực giữ. Ngắt nguồn servo ngay.');
  await expect(page.getByText('Đã dừng khẩn')).toHaveCount(0);
  expect((await lastStates()).some((x) => x.s.includes('Đã dừng khẩn'))).toBe(false);
  await expectNoSeriousA11y(page);
  await shot(page, 'd1a-estop-incomplete');
  expect(errors).toEqual([]);
});
