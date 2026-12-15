// SPDX-License-Identifier: Apache-2.0
// Mốc D1 (TD.1) và T2.9h trên robot ảo, camera giả, runtime thật và recorder.worker thật (WP-303b, WP-308a):
// thiết bị → kiểm tra → calibration mẫu → teleop → ghi episode có video → chốt dataset; lấy file khỏi OPFS và
// cho LeRobotDataset 0.6.1 load, lặp hết khung, giải mã bằng PyAV và torchcodec
// (`tools/compat/faibotic_compat/load_dataset.py`). Calibrate đủ bước đã có ở `d1a.spec.ts`.
// Bước Python cần COMPAT_PYTHON (python có lerobot 0.6.1); thiếu thì bỏ qua bước đó.
import { expect, test } from '@playwright/test';
import {
  exportOpfs,
  finalize,
  lerobotLoad,
  openAndTeleop,
  record,
  save,
  setup,
} from './d1-flow.ts';
import { goScreen, watchConsole } from './helpers.ts';

test.describe('mốc D1 trên robot ảo', () => {
  test.use({ viewport: { width: 1280, height: 900 } });
  test.setTimeout(240_000);

  test('TD.1: ghi 3 episode có video, chốt, LeRobotDataset 0.6.1 load được', async ({
    page,
  }, info) => {
    const errors = watchConsole(page);
    const repoId = 'lab-robot/d1-twin';
    await setup(page);
    await openAndTeleop(page, repoId);
    for (const [i, task] of ['Gắp khối đỏ', 'Gắp khối xanh', 'Gắp khối đỏ'].entries()) {
      await record(page, task);
      await save(page, i + 1);
    }
    await finalize(page);
    const out = info.outputPath('dataset');
    const files = await exportOpfs(page, repoId, out);
    expect(files).toEqual(
      expect.arrayContaining([
        'meta/info.json',
        'meta/tasks.parquet',
        'data/chunk-000/file-002.parquet',
        'videos/observation.images.up/chunk-000/file-002.mp4',
      ]),
    );
    const res = lerobotLoad(out, repoId, 3);
    console.log(`TD.1 ${res.trim()}`);
    if (!res.startsWith('bỏ qua')) expect(JSON.parse(res)).toMatchObject({ ok: true });
    expect(errors).toEqual([]);
  });

  test('T2.9h: follower quá nhiệt lúc đang ghi: episode bị bỏ, episode trước còn nguyên, dataset load được', async ({
    page,
  }, info) => {
    const repoId = 'lab-robot/t29h';
    await setup(page);
    await openAndTeleop(page, repoId);
    await record(page, 'Gắp khối đỏ');
    await save(page, 1);
    await record(page, 'Gắp khối xanh', 10);
    await goScreen(page, 'Kiểm tra');
    await page.getByRole('radio', { name: 'Tay follower' }).check();
    await page.getByLabel('Giả lập lỗi (robot ảo)').selectOption('overheat');
    await expect(page.getByTestId('session-status')).toContainText('Có lỗi', { timeout: 5000 });
    await page.getByLabel('Giả lập lỗi (robot ảo)').selectOption('none');
    await page.getByRole('button', { name: 'Đặt lại' }).click();
    await goScreen(page, 'Ghi dữ liệu');
    await expect(page.getByTestId('record-saved')).toContainText('Đã lưu: 1 episode');
    await finalize(page);
    const out = info.outputPath('dataset');
    const files = await exportOpfs(page, repoId, out);
    expect(files.filter((f) => f.endsWith('.mp4'))).toEqual([
      'videos/observation.images.up/chunk-000/file-000.mp4',
    ]);
    const res = lerobotLoad(out, repoId, 1);
    console.log(`T2.9h ${res.trim()}`);
    if (!res.startsWith('bỏ qua')) expect(JSON.parse(res)).toMatchObject({ ok: true });
  });
});
