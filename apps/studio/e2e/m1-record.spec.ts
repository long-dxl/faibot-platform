// SPDX-License-Identifier: Apache-2.0
// TM.14 (bản build thường, lane m1-record): Platform ghi dataset Faibot M1 với runtime THẬT (plugin `faibot_m1`, VirtualM1
// trên bus ảo), recorder.worker thật, hai camera giả. Màn Ghi mở cho M1 (màn Chạy vẫn khoá), chọn kiểu lái ngay trên
// màn Ghi; episode 0 hai tay đối xứng, episode 1 chỉ tay trái; chốt; lấy file khỏi OPFS rồi cho LeRobot 0.6.1 kiểm
// (`tools/compat/tests/test_record_m1_studio.py`: nạp được, names/shape 15 khớp, action theo ADR ghi dataset M1).
// Bước Python cần COMPAT_PYTHON (python có lerobot 0.6.1); thiếu thì bỏ qua bước đó.
import { execFileSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import { exportOpfs, finalize, save } from './d1-flow.ts';
import {
  expectNoOverflow,
  expectNoSeriousA11y,
  goScreen,
  recordEpisode,
  shot,
  watchConsole,
} from './helpers.ts';

const COMPAT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../tools/compat');

async function setupM1(page: Page): Promise<void> {
  await page.goto('/thiet-bi');
  const f = page.getByTestId('arm-follower');
  await f.getByRole('radio', { name: 'Faibot M1', exact: true }).check();
  await f.getByRole('button', { name: /^Kết nối tay follower Faibot M1/ }).click();
  await expect(f.getByTestId('arm-follower-status')).toContainText('Đã kết nối');
  const l = page.getByTestId('arm-leader');
  await l.getByRole('button', { name: /^Kết nối/ }).click();
  await expect(l.getByTestId('arm-leader-status')).toContainText('Đã kết nối');
  for (const role of ['leader', 'follower'] as const) {
    const card = page.getByTestId(`arm-${role}`);
    await card.getByRole('button', { name: 'Dùng calibration mẫu' }).click();
    await expect(card.getByTestId(`arm-${role}-status`)).toContainText('Sẵn sàng');
  }
  for (const name of ['up', 'wrist']) {
    await page.getByRole('combobox', { name: 'Tên', exact: true }).selectOption(name);
    await page.getByRole('combobox', { name: 'Nguồn camera' }).selectOption('fake');
    await page.getByRole('button', { name: 'Thêm camera' }).click();
    await expect(page.getByTestId(`camera-${name}`)).toBeVisible();
  }
}

async function startTeleop(page: Page, mode: string): Promise<void> {
  await page.getByRole('radio', { name: mode }).check();
  await page.getByRole('button', { name: 'Bắt đầu teleop' }).click();
  await expect(page.getByTestId('session-status')).toContainText('Đang teleop');
  await expect(page.getByTestId('record-m1-note')).toContainText(
    `Đang lái: ${mode.toLowerCase()}.`,
  );
}

/** Dừng teleop ở màn Teleop (giữ dataset mở) rồi quay lại màn Ghi. */
async function stopTeleop(page: Page): Promise<void> {
  await goScreen(page, 'Teleop');
  await page.getByRole('button', { name: 'Dừng teleop' }).click();
  await expect(page.getByTestId('session-status')).toContainText('Rảnh');
  await goScreen(page, 'Ghi dữ liệu');
}

test.describe('TM.14 ghi dataset Faibot M1 trên bus ảo', () => {
  test.setTimeout(240_000);

  test('1280px: ghi 2 episode M1 (đối xứng, tay trái), chốt, LeRobot 0.6.1 nạp được, action theo ADR', async ({
    page,
  }, info) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    const errors = watchConsole(page);
    const repoId = 'lab-robot/m1-studio';
    await setupM1(page);
    await goScreen(page, 'Ghi dữ liệu');
    await expect(page.getByTestId('record-locked')).toHaveCount(0);
    await page.getByLabel('Tên dataset trên Hugging Face').fill(repoId);
    await page.getByRole('button', { name: 'Mở dataset' }).click();
    await expect(page.getByTestId('record-phase')).toHaveAttribute('data-phase', 'ready', {
      timeout: 10_000,
    });
    const note = page.getByTestId('record-m1-note');
    await expect(note).toContainText('luôn ghi đủ 15 khớp');
    await expect(note).toContainText('lift khoá ghi vị trí đọc được');

    await startTeleop(page, 'Hai tay đối xứng');
    // Đang teleop: không đổi kiểu lái giữa chừng.
    await expect(page.getByRole('radio', { name: 'Tay trái' })).toBeDisabled();
    await recordEpisode(page, 'Hai tay gắp khối', 45);
    await expectNoSeriousA11y(page);
    await expectNoOverflow(page);
    await shot(page, 'm1-ghi-1280');
    await save(page, 1);

    await stopTeleop(page);
    await startTeleop(page, 'Tay trái');
    await recordEpisode(page, 'Tay trái gắp khối', 30);
    // Giữa episode 1 (robot ảo): người đẩy tay phải đang giữ lực (servo kéo về goal), rồi lift bị nâng từ ngoài.
    // Dataset phải ghi action tay phải = goal giữ (không theo vị trí đọc), action lift = vị trí đọc (đổi theo).
    await goScreen(page, 'Kiểm tra');
    await page.getByRole('radio', { name: 'Tay follower' }).check();
    const sim = page.getByLabel('Giả lập lỗi (robot ảo)');
    await sim.selectOption({ label: 'Người đẩy tay phải đang giữ lực' });
    await page.waitForTimeout(500);
    await sim.selectOption({ label: 'Lift bị nâng 0,1 m từ ngoài' });
    await page.waitForTimeout(500);
    await sim.selectOption({ label: 'Không có lỗi' });
    await expect(page.getByTestId('session-status')).toContainText('Đang ghi');
    await goScreen(page, 'Ghi dữ liệu');
    await save(page, 2);
    await stopTeleop(page);
    await finalize(page);

    // Màn Chạy vẫn khoá với M1.
    await goScreen(page, 'Chạy');
    await expect(page.getByTestId('run-locked')).toContainText(
      'Chưa chạy policy được với Faibot M1',
    );

    const out = info.outputPath('dataset');
    const files = await exportOpfs(page, repoId, out);
    expect(files).toEqual(
      expect.arrayContaining([
        'meta/info.json',
        'videos/observation.images.up/chunk-000/file-001.mp4',
        'videos/observation.images.wrist/chunk-000/file-001.mp4',
      ]),
    );
    expect(errors).toEqual([]);
    const py = process.env['COMPAT_PYTHON'];
    if (!py) {
      console.log('TM.14 bỏ qua bước LeRobot: chưa có COMPAT_PYTHON');
      return;
    }
    const res = execFileSync(
      py,
      [
        '-m',
        'pytest',
        '-q',
        '--color=no',
        '-p',
        'no:cacheprovider',
        'tests/test_record_m1_studio.py',
      ],
      {
        cwd: COMPAT,
        encoding: 'utf8',
        timeout: 180_000,
        env: { ...process.env, M1_STUDIO_DATASET: out, M1_STUDIO_REPO_ID: repoId },
      },
    );
    console.log(`TM.14 LeRobot 0.6.1: ${res.trim().split('\n').at(-1)}`);
    expect(res).toMatch(/^4 passed in /m);
  });

  test('390px sáng/tối: màn Ghi M1 có chọn kiểu lái và câu 15 khớp, không tràn, axe sạch', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 900 });
    await setupM1(page);
    await goScreen(page, 'Ghi dữ liệu');
    await page.getByLabel('Tên dataset trên Hugging Face').fill('lab-robot/m1-390');
    await page.getByRole('button', { name: 'Mở dataset' }).click();
    await expect(page.getByTestId('record-phase')).toHaveAttribute('data-phase', 'ready', {
      timeout: 10_000,
    });
    await expect(page.getByRole('group', { name: 'Kiểu teleop Faibot M1' })).toBeVisible();
    await expect(page.getByTestId('record-m1-note')).toContainText('15 khớp');
    for (const scheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      await expectNoSeriousA11y(page);
      await expectNoOverflow(page);
      await shot(page, `m1-ghi-390-${scheme}`);
    }
  });
});
