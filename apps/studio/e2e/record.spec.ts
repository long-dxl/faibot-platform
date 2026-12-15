// SPDX-License-Identifier: Apache-2.0
// WP-308b: màn Ghi dữ liệu và màn Dataset trên robot ảo. Ghi 3 episode trên twin, bỏ một episode có xác
// nhận, runtime bỏ episode khi mất kết nối (cảnh báo tiếng Việt), chốt dataset, xem lại, nút tải lên,
// dọn dữ liệu. TUI.1 ở 1280/1024/390 px sáng/tối; TUI.2 bằng bàn phím. Chạy trên runtime thật (C5 record, WP-209)
// và bản giả; recorder là recorder.worker thật (ghi LeRobotDataset v3 vào OPFS, video WebCodecs).
// WP-303b.
import { expect, test, type Page } from '@playwright/test';
import {
  connectVirtual,
  expectNoOverflow,
  expectNoSeriousA11y,
  ensureRecording,
  goScreen,
  recordEpisode,
  shot,
  watchConsole,
} from './helpers.ts';

/** Hai tay ảo có calibration mẫu, đang ở màn Ghi dữ liệu. */
async function ready(page: Page, camera = false): Promise<void> {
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
  if (camera) {
    await page.getByRole('combobox', { name: 'Tên', exact: true }).selectOption('up');
    await page.getByRole('combobox', { name: 'Nguồn camera' }).selectOption('fake');
    await page.getByRole('button', { name: 'Thêm camera' }).click();
    await expect(page.getByTestId('camera-up')).toBeVisible();
  }
  await goScreen(page, 'Ghi dữ liệu');
}

async function openDataset(page: Page, repoId: string): Promise<void> {
  await page.getByLabel('Tên dataset trên Hugging Face').fill(repoId);
  await page.getByRole('button', { name: 'Mở dataset' }).click();
  await expect(page.getByTestId('record-phase')).toHaveAttribute('data-phase', 'ready');
  await expect(page.getByTestId('record-repo')).toHaveText(repoId);
}

async function startTeleop(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Bắt đầu teleop' }).click();
  await expect(page.getByTestId('session-status')).toContainText('Đang teleop');
}

async function saveEpisode(page: Page, expectSaved: number): Promise<void> {
  await page.getByRole('button', { name: 'Dừng và lưu' }).click();
  await expect(page.getByTestId('record-saved')).toContainText(`Đã lưu: ${expectSaved} episode`);
  await expect(page.getByTestId('record-phase')).toHaveAttribute('data-phase', 'ready');
}

test.describe('ghi dữ liệu trên robot ảo', () => {
  test.use({ viewport: { width: 1280, height: 900 } });

  test('ghi 3 episode, bỏ 1 episode có xác nhận, chốt, xem lại, tải lên, dọn', async ({ page }) => {
    const errors = watchConsole(page);
    await page.goto('/ghi-du-lieu');
    await expect(page.getByRole('heading', { level: 2, name: /Chưa có phiên ghi/ })).toBeVisible();
    await expect(page.getByTestId('recorder-standin')).toHaveCount(0);
    await page.goto('/thiet-bi');
    await ready(page, true);
    await expect(page.getByTestId('record-phase')).toContainText('Chưa mở dataset');
    await expect(page.getByLabel(/observation\.images\.up/)).toBeChecked();
    // Kích thước ảnh lấy từ khung thật của camera (camera ảo 320×240), không đoán 640×480.
    await expect(page.getByTestId('record-camera-size-up')).toHaveText('320×240');

    // Tên sai dạng: báo ngay dưới ô, không gọi runtime.
    await page.getByLabel('Tên dataset trên Hugging Face').fill('gap-khoi');
    await page.getByRole('button', { name: 'Mở dataset' }).click();
    await expect(page.getByText('Tên cần có một dấu “/”')).toBeVisible();

    await openDataset(page, 'lab-robot/gap-khoi');
    await expect(page.getByRole('button', { name: 'Ghi episode' })).toBeDisabled();
    await startTeleop(page);

    await recordEpisode(page, 'Gắp khối đỏ bỏ vào hộp');
    await shot(page, 'ghi-du-lieu-dang-ghi');
    await saveEpisode(page, 1);

    // Bỏ episode: hỏi lại; "Ghi tiếp" giữ episode, "Bỏ episode" bỏ hẳn.
    await recordEpisode(page, 'Gắp khối xanh', 5);
    await page.getByRole('button', { name: 'Bỏ episode' }).click();
    const confirm = page.getByRole('alertdialog', { name: 'Bỏ episode 1?' });
    await expect(confirm).toBeVisible();
    await expect(confirm.getByRole('button', { name: 'Bỏ episode 1' })).toBeFocused();
    await shot(page, 'ghi-du-lieu-xac-nhan-bo');
    await confirm.getByRole('button', { name: 'Ghi tiếp' }).click();
    await expect(page.getByTestId('record-phase')).toHaveAttribute('data-phase', 'recording');
    await page.getByRole('button', { name: 'Bỏ episode' }).click();
    await page.getByRole('button', { name: 'Bỏ episode 1' }).click();
    await expect(page.getByTestId('record-phase')).toHaveAttribute('data-phase', 'ready');
    await expect(page.getByTestId('session-status')).toContainText('Đang teleop');
    await expect(page.getByTestId('record-takes')).toContainText('Đã bỏ (bạn chọn bỏ)');
    await expect(page.getByTestId('record-saved')).toContainText('Đã lưu: 1 episode');

    await recordEpisode(page, 'Gắp khối vàng');
    await saveEpisode(page, 2);
    await recordEpisode(page, 'Gắp khối tím');
    await saveEpisode(page, 3);
    await expect(page.getByTestId('record-takes')).toContainText('Đã lưu');
    await shot(page, 'ghi-du-lieu-3-episode');

    await page.getByRole('button', { name: 'Chốt dataset' }).click();
    await expect(page.getByTestId('record-phase')).toHaveAttribute('data-phase', 'closed');

    await goScreen(page, 'Dataset');
    const row = page.getByTestId('storage-row-lab-robot/gap-khoi');
    await expect(row).toContainText('3');
    await expect(row).toContainText('Đã chốt');
    const review = page.getByTestId('dataset-review');
    await expect(review.getByTestId('dataset-episodes').locator('tbody tr')).toHaveCount(3);
    await review.getByRole('button', { name: 'Xem episode 2' }).click();
    await expect(review.getByTestId('review-episode')).toContainText('Gắp khối tím');
    // Recorder thật: 3 data + 3 meta/episodes + 3 mp4 (camera up) + tasks + info + stats.
    await expect(review.getByText('12 file theo bố cục LeRobot v3.0')).toBeVisible();
    // Tải lên thật (WP-U02) cần đăng nhập Hugging Face: chưa đăng nhập thì nút khoá kèm lý do (upload.spec.ts).
    await expect(review.getByRole('button', { name: 'Tải lên Hugging Face' })).toBeDisabled();
    await expect(review.getByTestId('upload-need-login')).toBeVisible();
    await shot(page, 'dataset-xem-lai');

    await row.getByRole('button', { name: 'Dọn dữ liệu lab-robot/gap-khoi' }).click();
    const clear = page.getByRole('alertdialog');
    await expect(clear).toContainText('chưa tải lên Hugging Face');
    // Kho OPFS lỗi: hộp xác nhận ở lại, nói rõ chưa dọn được; dữ liệu còn nguyên (không đóng như đã xong).
    await page.evaluate(() => {
      const st = navigator.storage as StorageManager & { __get?: StorageManager['getDirectory'] };
      st.__get = st.getDirectory.bind(st);
      st.getDirectory = () => Promise.reject(new DOMException('giả lập', 'InvalidStateError'));
    });
    await clear.getByRole('button', { name: 'Dọn dữ liệu' }).click();
    await expect(clear.getByTestId('clear-failed')).toContainText('Chưa dọn được');
    await expect(row).toContainText('Đã chốt');
    await page.evaluate(() => {
      const st = navigator.storage as StorageManager & { __get?: StorageManager['getDirectory'] };
      if (st.__get) st.getDirectory = st.__get;
    });
    await clear.getByRole('button', { name: 'Thử dọn lại' }).click();
    await expect(
      page.getByRole('heading', { level: 2, name: /Chưa có dataset nào/ }),
    ).toBeVisible();
    expect(errors).toEqual([]);
  });

  test('ghi tiếp dataset đã chốt (resume): nút Ghi tiếp, báo số episode đã lưu, nối episode mới', async ({
    page,
  }) => {
    const errors = watchConsole(page);
    await page.goto('/thiet-bi');
    await ready(page);
    await openDataset(page, 'lab-robot/ghi-tiep');
    await startTeleop(page);
    await recordEpisode(page, 'Gắp khối đỏ bỏ vào hộp', 5);
    await saveEpisode(page, 1);
    await page.getByRole('button', { name: 'Chốt dataset' }).click();
    await expect(page.getByTestId('record-phase')).toHaveAttribute('data-phase', 'closed');

    await page.getByLabel('Tên dataset trên Hugging Face').fill('lab-robot/ghi-tiep');
    await expect(page.getByTestId('record-existing')).toContainText('1 episode');
    await page.getByRole('button', { name: 'Ghi tiếp dataset này' }).click();
    await expect(page.getByTestId('record-phase')).toHaveAttribute('data-phase', 'ready');
    await expect(page.getByTestId('record-recovery')).toHaveText('Ghi tiếp sau 1 episode đã lưu.');
    await recordEpisode(page, 'Gắp khối xanh', 5);
    await saveEpisode(page, 2);
    await page.getByRole('button', { name: 'Chốt dataset' }).click();
    await goScreen(page, 'Dataset');
    // Cột Episode của dòng dataset (ô có testid riêng, không dựa vào thứ tự cột): tổng sau khi ghi tiếp.
    await expect(page.getByTestId('storage-episodes-lab-robot/ghi-tiep')).toHaveText('2');
    await expect(page.getByTestId('storage-row-lab-robot/ghi-tiep')).toContainText(
      'lab-robot/ghi-tiep',
    );
    expect(errors).toEqual([]);
  });

  test('mất kết nối follower giữa lúc ghi: episode bị bỏ, cảnh báo tiếng Việt', async ({
    page,
  }) => {
    await page.goto('/thiet-bi');
    await ready(page);
    await openDataset(page, 'lab-robot/mat-ket-noi');
    await startTeleop(page);
    await recordEpisode(page, 'Gắp khối', 5);
    await goScreen(page, 'Kiểm tra');
    await page.getByRole('radio', { name: 'Tay follower' }).check();
    await page.getByLabel('Giả lập lỗi (robot ảo)').selectOption('disconnect');
    await expect(page.getByTestId('session-status')).toContainText('Có lỗi');
    await goScreen(page, 'Ghi dữ liệu');
    const warn = page.getByTestId('record-discarded');
    await expect(warn).toContainText('Mất kết nối với tay máy');
    await expect(warn).toContainText('Episode 0 đã bị bỏ');
    await expect(warn).toContainText('bus.disconnected');
    await expect(page.getByTestId('record-takes')).toContainText('Đã bỏ: Mất kết nối với tay máy');
    await expect(page.getByTestId('record-phase')).toHaveAttribute('data-phase', 'ready');
    await shot(page, 'ghi-du-lieu-bo-episode-mat-ket-noi');
    await warn.getByRole('button', { name: 'Đóng' }).click();
    await expect(warn).toHaveCount(0);
  });
});

for (const width of [1280, 1024, 390] as const) {
  for (const scheme of ['light', 'dark'] as const) {
    test(`ghi dữ liệu và dataset TUI.1 ${width}px ${scheme === 'light' ? 'sáng' : 'tối'}`, async ({
      page,
    }) => {
      // Năm lần quét axe trên trang có video và vòng điều khiển: máy chạy test tải nặng cần hơn 30 s.
      test.setTimeout(90_000);
      await page.setViewportSize({ width, height: 900 });
      await page.emulateMedia({ colorScheme: scheme });
      await page.goto('/thiet-bi');
      await ready(page, true);
      await expectNoSeriousA11y(page);
      await expectNoOverflow(page);
      await openDataset(page, `lab-robot/tui-${width}-${scheme}`);
      await startTeleop(page);
      await recordEpisode(page, 'Gắp khối đỏ bỏ vào hộp', 5);
      await expectNoSeriousA11y(page);
      await expectNoOverflow(page);
      await shot(page, `ghi-du-lieu-${width}-${scheme}`);
      await ensureRecording(page, 'Gắp khối đỏ bỏ vào hộp');
      await page.getByRole('button', { name: 'Bỏ episode' }).click();
      await expectNoSeriousA11y(page);
      const confirmDiscard = page.getByRole('button', { name: 'Bỏ episode 0' });
      // Runtime tự bỏ episode (giảm nhịp) trong lúc quét axe thì hộp xác nhận đóng: không còn gì để bỏ.
      if ((await confirmDiscard.count()) > 0) await confirmDiscard.click();
      await recordEpisode(page, 'Gắp khối xanh', 5);
      await ensureRecording(page, 'Gắp khối xanh');
      await saveEpisode(page, 1);
      await page.getByRole('button', { name: 'Chốt dataset' }).click();
      await goScreen(page, 'Dataset');
      await expectNoSeriousA11y(page);
      await expectNoOverflow(page);
      await page
        .getByRole('button', { name: `Dọn dữ liệu lab-robot/tui-${width}-${scheme}` })
        .click();
      await expectNoSeriousA11y(page);
      await shot(page, `dataset-${width}-${scheme}`);
    });
  }
}

test('TUI.2 ghi và bỏ episode bằng bàn phím', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto('/thiet-bi');
  await ready(page);
  const repo = page.getByLabel('Tên dataset trên Hugging Face');
  for (let i = 0; i < 40; i++) {
    if (await repo.evaluate((e) => e === document.activeElement)) break;
    await page.keyboard.press('Tab');
  }
  await expect(repo).toBeFocused();
  await page.keyboard.type('lab-robot/ban-phim');
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('record-phase')).toHaveAttribute('data-phase', 'ready');

  const task = page.getByLabel('Việc trong episode (task)');
  await task.focus();
  await page.keyboard.type('Gắp khối');
  const teleop = page.getByRole('button', { name: 'Bắt đầu teleop' });
  for (let i = 0; i < 10; i++) {
    if (await teleop.evaluate((e) => e === document.activeElement)) break;
    await page.keyboard.press('Tab');
  }
  await expect(teleop).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('session-status')).toContainText('Đang teleop');

  const rec = page.getByRole('button', { name: 'Ghi episode' });
  await rec.focus();
  await page.keyboard.press('Space');
  await expect(page.getByTestId('record-phase')).toHaveAttribute('data-phase', 'recording');

  // Bỏ episode: Esc huỷ hộp xác nhận, focus nằm trên nút bỏ khi hộp mở.
  await page.getByRole('button', { name: 'Bỏ episode' }).focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('button', { name: 'Bỏ episode 0' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('alertdialog')).toHaveCount(0);
  await expect(page.getByTestId('record-phase')).toHaveAttribute('data-phase', 'recording');

  await page.getByRole('button', { name: 'Dừng và lưu' }).focus();
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('record-saved')).toContainText('Đã lưu: 1 episode');
});
