// SPDX-License-Identifier: Apache-2.0
// ML.10 trạm bàn (docs/M1-LITE-lerobot.md mục 1.3) trên runtime THẬT (`@faibotic/runtime/worker`, plugin
// `faibot_m1_lite` chế độ `tram_ban`, VirtualM1Lite trạm bàn: hai tay, không bánh, không lift): chọn Trạm bàn ở màn kết
// nối → calibrate 12 servo → teleop không leader, jog tay, không có đế/lift trên màn → ghi 3 camera → dataset
// `robot_type` `faibot_m1_lite_tram_ban`, `action`/`observation.state` 12 chiều. Chọn sai chế độ hai chiều: robot ảo
// vật lý cố định (sessionStorage `studio-e2e-m1lite-robot`) → `hal.config_mismatch` kèm câu gợi ý chế độ đúng.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { exportOpfs } from './d1-flow.ts';
import { expectNoOverflow, expectNoSeriousA11y, goScreen, recordEpisode } from './helpers.ts';

const ARM12 = ['left', 'right'].flatMap((s) =>
  ['shoulder_pan', 'shoulder_lift', 'elbow_flex', 'wrist_flex', 'wrist_roll', 'gripper'].map(
    (j) => `arm_${s}_${j}.pos`,
  ),
);

async function pick(page: Page, station: 'Trạm bàn' | 'Robot di động') {
  await page.goto('/thiet-bi');
  const f = page.getByTestId('arm-follower');
  await f.getByRole('radio', { name: 'Faibot M1 bản gọn' }).check();
  await f.getByTestId('m1lite-station').getByRole('radio', { name: station }).check();
  await f.getByRole('button', { name: /^Kết nối tay follower Faibot M1 bản gọn/ }).click();
  return f;
}

test('ML.10 trạm bàn thật 1280: chọn Trạm bàn, calibrate 12 servo, teleop jog, ghi 3 camera, dataset 12 chiều', async ({
  page,
}, info) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1280, height: 900 });
  const f = await pick(page, 'Trạm bàn');
  await expect(f.getByTestId('arm-follower-status')).toContainText('Đã kết nối');
  await expect(f.getByTestId('servo-table').locator('tbody tr')).toHaveCount(12);
  await expect(f).toContainText('faibot_m1_lite_tram_ban');
  for (const name of ['forward', 'wrist_left', 'wrist_right']) {
    await page.getByRole('combobox', { name: 'Tên', exact: true }).selectOption(name);
    await page.getByRole('combobox', { name: 'Nguồn camera' }).selectOption('usb');
    await page.getByRole('button', { name: 'Thêm camera' }).click();
    await expect(page.getByTestId(`camera-${name}`)).toBeVisible();
  }

  await goScreen(page, 'Calibrate');
  await page.getByRole('button', { name: 'Bắt đầu calibrate' }).click();
  await page.getByRole('button', { name: 'Đã đỡ hai tay, bắt đầu' }).click();
  await page.getByRole('button', { name: 'Đã đặt giữa hai tay, ghi vị trí' }).click();
  await page.getByRole('button', { name: 'Bắt đầu ghi' }).click();
  await expect(page.getByTestId('range-table').locator('tbody tr[data-motor]')).toHaveCount(10);
  await page.waitForTimeout(6000);
  await page.getByRole('button', { name: 'Dừng ghi' }).click();
  await page.getByRole('button', { name: 'Lưu calibration' }).click();
  await expect(page.getByRole('heading', { level: 2, name: 'Kết quả calibrate' })).toBeVisible();
  const file = await page.evaluate(() =>
    localStorage.getItem('faibotic.calibration/robots/faibot_m1_lite/follower_a.json'),
  );
  const cal = JSON.parse(file ?? '{}') as Record<string, unknown>;
  expect(Object.keys(cal)).toHaveLength(12);
  expect(cal['base_left_wheel']).toBeUndefined();

  // Teleop không leader: không có đế, lift trên màn; jog tay chạy.
  await goScreen(page, 'Teleop');
  await expect(page.getByTestId('m1lite-station-note')).toBeVisible();
  await expect(page.getByTestId('base-state')).toHaveCount(0);
  await expect(page.getByTestId('lift-state')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Về gốc lift' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Bắt đầu teleop' }).click();
  await expect(page.getByTestId('session-status')).toContainText('Đang teleop');
  await expectNoSeriousA11y(page);
  await expectNoOverflow(page);
  await page.getByRole('button', { name: 'Dừng teleop' }).click();
  await expect(page.getByTestId('session-status')).toContainText('Rảnh');

  // Ghi: không bị chặn vì lift (không có lift); câu dataset nêu 12 chiều và robot_type trạm bàn.
  await goScreen(page, 'Ghi dữ liệu');
  for (const name of ['forward', 'wrist_left', 'wrist_right']) {
    await expect(page.getByTestId(`record-camera-size-${name}`)).toHaveText('640×480', {
      timeout: 15_000,
    });
  }
  const repoId = 'lab-robot/m1lite-tram-ban';
  await page.getByLabel('Tên dataset trên Hugging Face').fill(repoId);
  await page.getByRole('button', { name: 'Mở dataset' }).click();
  await expect(page.getByTestId('record-phase')).toHaveAttribute('data-phase', 'ready');
  await expect(page.getByTestId('record-m1lite-note')).toContainText('12 chiều');
  await expect(page.getByTestId('record-m1lite-note')).toContainText('faibot_m1_lite_tram_ban');
  await page.getByRole('button', { name: 'Bắt đầu teleop' }).click();
  await expect(page.getByTestId('session-status')).toContainText('Đang teleop');
  await expect(page.getByTestId('record-lift-block')).toHaveCount(0);
  await recordEpisode(page, 'Gắp khối trên bàn', 20);
  await page.keyboard.down('2');
  await page.waitForTimeout(500);
  await page.keyboard.up('2');
  await page.getByRole('button', { name: 'Dừng và lưu' }).click();
  await expect(page.getByTestId('record-saved')).toContainText('1 episode', { timeout: 60_000 });

  const out = info.outputPath('dataset');
  const files = await exportOpfs(page, repoId, out);
  expect(files).toContain('meta/info.json');
  const meta = JSON.parse(readFileSync(join(out, 'meta/info.json'), 'utf8')) as {
    robot_type: string;
    features: Record<string, { shape: number[]; names: unknown }>;
  };
  expect(meta.robot_type).toBe('faibot_m1_lite_tram_ban');
  for (const k of ['action', 'observation.state']) {
    expect(meta.features[k]?.shape).toEqual([12]);
    expect(meta.features[k]?.names).toEqual(ARM12);
  }
  expect(Object.keys(meta.features).filter((k) => k.startsWith('observation.images.'))).toEqual([
    'observation.images.forward',
    'observation.images.wrist_left',
    'observation.images.wrist_right',
  ]);
});

for (const [robot, station, title] of [
  ['single', 'Trạm bàn', 'Robot này đang lắp trên đế, hãy chọn Robot di động'],
  ['tram_ban', 'Robot di động', 'Robot này là trạm bàn, không phải robot di động'],
] as const) {
  test(`ML.10 lệch chế độ: robot ảo ${robot}, chọn ${station} → hal.config_mismatch có gợi ý, không kết nối`, async ({
    page,
  }) => {
    await page.addInitScript((r) => sessionStorage.setItem('studio-e2e-m1lite-robot', r), robot);
    const f = await pick(page, station);
    const banner = page.locator('[data-code="hal.config_mismatch"]').first();
    await expect(banner).toBeVisible({ timeout: 15_000 });
    await expect(banner).toContainText(title);
    await expect(f.getByTestId('arm-follower-status')).toContainText('Chưa kết nối');
    await expectNoSeriousA11y(page);
  });
}
