// SPDX-License-Identifier: Apache-2.0
// ML.15 (đo, không chặn): ghi 3 camera 640×480 ở 30 fps trong 5 phút trên runtime thật và recorder.worker thật (mã hoá
// WebCodecs, ghi OPFS). Camera là thiết bị giả của Chrome qua getUserMedia (640×480, đi đúng đường camera USB). Robot là
// Faibot M1 bản gọn ảo (`faibot_m1_lite`, cấu hình test để lift về gốc được), 3 camera forward, wrist_left, wrist_right.
// Kèm phép đo fps nguồn của camera giả (1 và 3 luồng cùng lúc, xin 30 và 15 fps) để tách nguyên nhân ảnh dùng lại.
// Chỉ chạy khi đặt E2E_PERF=1 (ví dụ `E2E_PERF=1 E2E_PERF_SECONDS=300 pnpm exec playwright test e2e/ml15-perf.spec.ts`).
// Ngưỡng: khung camera dùng lại (lỡ khung) ≤ 1 %, số khung đúng nhịp 30 fps (thiếu ≤ 1 %), hàng đợi mã hoá không tăng
// mãi (trung bình nửa sau không quá nửa đầu + 2 khung). Không đạt thì ghi số, không làm đỏ verify.
import { expect, test, type Page } from '@playwright/test';
import { goScreen, recordEpisode } from './helpers.ts';

const CAMS = ['forward', 'wrist_left', 'wrist_right'] as const;

const SECONDS = Number(process.env['E2E_PERF_SECONDS'] ?? 300);

interface Sample {
  readonly s: number;
  readonly frames: number;
  readonly queue: number;
  readonly reusedImages: number;
  readonly heldFrames: number;
}

async function sample(page: Page, s: number): Promise<Sample> {
  const m = page.getByTestId('record-metrics');
  const text = (await m.textContent()) ?? '';
  const frames = Number(await page.getByTestId('record-frames').textContent());
  const queue = Number(/Hàng đợi mã hoá\s*(\d+)/.exec(text)?.[1] ?? NaN);
  const reused = /(\d+) khớp · (\d+) ảnh/.exec(text);
  return {
    s,
    frames,
    queue,
    heldFrames: Number(reused?.[1] ?? NaN),
    reusedImages: Number(reused?.[2] ?? NaN),
  };
}

test.describe('ML.15 đo ghi 3 camera', () => {
  test.skip(process.env['E2E_PERF'] !== '1', 'chỉ chạy khi đo (E2E_PERF=1)');
  test.setTimeout((SECONDS + 180) * 1000);

  test(`3 camera 640×480@30, ${SECONDS} s`, async ({ page }, info) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.addInitScript(() => sessionStorage.setItem('studio-e2e-m1lite-sim', '1'));
    await page.goto('/thiet-bi');
    const f = page.getByTestId('arm-follower');
    await f.getByRole('radio', { name: 'Faibot M1 bản gọn' }).check();
    await f.getByRole('button', { name: /^Kết nối tay follower Faibot M1 bản gọn/ }).click();
    await f.getByRole('button', { name: 'Dùng calibration mẫu' }).click();
    await expect(page.getByTestId('arm-follower-status')).toContainText('Sẵn sàng');
    for (const name of CAMS) {
      await page.getByRole('combobox', { name: 'Tên', exact: true }).selectOption(name);
      await page.getByRole('combobox', { name: 'Nguồn camera' }).selectOption('usb');
      await page.getByRole('button', { name: 'Thêm camera' }).click();
      await expect(page.getByTestId(`camera-${name}`)).toBeVisible();
    }
    await goScreen(page, 'Ghi dữ liệu');
    for (const name of CAMS) {
      await expect(page.getByTestId(`record-camera-size-${name}`)).toHaveText('640×480', {
        timeout: 15_000,
      });
    }
    await page.getByLabel('Tên dataset trên Hugging Face').fill('lab-robot/ml15-perf');
    await page.getByRole('button', { name: 'Mở dataset' }).click();
    await expect(page.getByTestId('record-phase')).toHaveAttribute('data-phase', 'ready');
    await page.getByRole('button', { name: 'Bắt đầu teleop' }).click();
    await expect(page.getByTestId('session-status')).toContainText('Đang teleop');
    const block = page.getByTestId('record-lift-block');
    await block.getByRole('button', { name: 'Về gốc lift' }).click();
    await expect(block).toHaveCount(0, { timeout: 15_000 });
    await recordEpisode(page, 'đo ML.15', 1, 30_000);

    const t0 = Date.now();
    const samples: Sample[] = [];
    while ((Date.now() - t0) / 1000 < SECONDS) {
      await page.waitForTimeout(10_000);
      const phase = await page.getByTestId('record-phase').getAttribute('data-phase');
      if (phase !== 'recording') break;
      samples.push(await sample(page, Math.round((Date.now() - t0) / 1000)));
    }
    const elapsed = (Date.now() - t0) / 1000;
    const last = samples.at(-1);
    await page.getByRole('button', { name: 'Dừng và lưu' }).click();
    await expect(page.getByTestId('record-phase')).toHaveAttribute('data-phase', 'ready', {
      timeout: 120_000,
    });
    const discarded = await page.getByTestId('record-discarded').count();
    const half = Math.floor(samples.length / 2);
    const mean = (xs: readonly Sample[]) =>
      xs.length === 0 ? 0 : xs.reduce((a, x) => a + x.queue, 0) / xs.length;
    const result = {
      seconds: Math.round(elapsed),
      frames: last?.frames ?? 0,
      expectedFrames: Math.round(elapsed * 30),
      reusedImages: last?.reusedImages ?? 0,
      heldFrames: last?.heldFrames ?? 0,
      reusedPct: last ? (100 * last.reusedImages) / Math.max(1, last.frames) : null,
      queueMeanFirstHalf: mean(samples.slice(0, half)),
      queueMeanSecondHalf: mean(samples.slice(half)),
      queueMax: Math.max(0, ...samples.map((x) => x.queue)),
      episodeDiscarded: discarded > 0,
      samples,
    };
    console.log(`ML.15 ${JSON.stringify({ ...result, samples: undefined })}`);
    await info.attach('ml15.json', {
      body: JSON.stringify(result, null, 2),
      contentType: 'application/json',
    });
    // Đo, không chặn: ghi kết quả bằng expect.soft để thấy trong báo cáo.
    expect.soft(result.episodeDiscarded, 'episode bị bỏ giữa chừng').toBe(false);
    expect.soft(result.reusedPct ?? 100, 'lỡ khung camera %').toBeLessThanOrEqual(1);
    expect
      .soft(result.queueMeanSecondHalf, 'hàng đợi mã hoá tăng mãi')
      .toBeLessThanOrEqual(result.queueMeanFirstHalf + 2);
  });

  test('fps nguồn của camera giả Chrome: 1 và 3 luồng, xin 30 và 15 fps', async ({
    page,
  }, info) => {
    await page.goto('/thiet-bi');
    const out: Record<string, number[]> = {};
    for (const want of [30, 15]) {
      for (const n of [1, 3]) {
        const fps = await page.evaluate(
          async ([want, n]) => {
            const streams = await Promise.all(
              Array.from({ length: n }, () =>
                navigator.mediaDevices.getUserMedia({
                  video: { width: 640, height: 480, frameRate: { ideal: want, max: want } },
                }),
              ),
            );
            const counts = streams.map(() => 0);
            const videos = streams.map((st, i) => {
              const v = document.createElement('video');
              v.muted = true;
              v.srcObject = st;
              const tick = () => {
                counts[i]! += 1;
                v.requestVideoFrameCallback(tick);
              };
              v.requestVideoFrameCallback(tick);
              void v.play();
              return v;
            });
            await new Promise((r) => setTimeout(r, 1000));
            const c0 = [...counts];
            await new Promise((r) => setTimeout(r, 5000));
            const res = counts.map((c, i) => (c - c0[i]!) / 5);
            for (const st of streams) for (const t of st.getTracks()) t.stop();
            for (const v of videos) v.srcObject = null;
            return res;
          },
          [want, n] as const,
        );
        out[`${want}fps_x${n}`] = fps;
      }
    }
    console.log(`ML.15 nguồn ${JSON.stringify(out)}`);
    await info.attach('ml15-source.json', {
      body: JSON.stringify(out, null, 2),
      contentType: 'application/json',
    });
  });
});
