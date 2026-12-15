// SPDX-License-Identifier: Apache-2.0
// TD.2 và TD.3 (WP-D01) trên hồ sơ Chrome mới (thư mục hồ sơ tạm, chưa từng mở): chạy hết TD.1 (robot ảo, camera
// giả, ghi 3 episode, chốt), rồi tải model ACT tí hon từ Hugging Face giả (`tools/export-onnx/tiny`, không tải
// checkpoint thật, không gọi Hub thật), nạp policy vào vòng điều khiển và chạy ngắn trên twin.
// TD.2: `navigator.storage.estimate().usage` dưới 1 GB; so `ps` trước khi mở Chrome và sau khi chạy xong: không có
// tiến trình mới nào không thuộc Chrome (xem `td-probe.ts`); `ps` lấy mẫu mỗi 500 ms trong suốt lúc chạy để bắt
// cả tiến trình sống ngắn.
// TD.3: màn Dataset, bấm "Dọn dữ liệu" cho dataset vừa ghi: `usage` dưới 50 MB (ngưỡng tạm).
// Giới hạn: model tí hon (vài KB) không đại diện cho dung lượng model ACT thật (cỡ trăm MB trong Cache Storage);
// số usage ở đây chỉ chứng minh luồng không để lại rác, chưa phải số đo với model thật.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type BrowserContext } from '@playwright/test';
import { exportOpfs, lerobotLoad, recordThreeAndFinalize } from './d1-flow.ts';
import { installFakeHf, pinModel } from './fake-hf.ts';
import { goScreen, watchConsole } from './helpers.ts';
import { diffProcs, psList, sampleProcs, storageDetails, storageUsage } from './td-probe.ts';

const TINY = join(dirname(fileURLToPath(import.meta.url)), '../../../tools/export-onnx/tiny');
const SHA = 'e'.repeat(40);
const MODEL = 'lab-robot/act-tiny';
const REPO = 'lab-robot/td-twin';
const GB = 1024 ** 3;
const MB = 1024 ** 2;

const mb = (n: number): string => `${(n / MB).toFixed(1)} MB`;

test.describe('TD.2, TD.3: hồ sơ Chrome mới, dung lượng và tiến trình', () => {
  test.setTimeout(360_000);
  let profile = '';
  let context: BrowserContext | null = null;
  let sampler: ReturnType<typeof sampleProcs> | null = null;

  test.afterEach(async () => {
    await sampler?.stop();
    sampler = null;
    await context?.close();
    context = null;
    if (profile !== '') rmSync(profile, { recursive: true, force: true });
  });

  test('TD.2 chạy hết TD.1 cộng nạp model ACT: usage dưới 1 GB, không tiến trình mới ngoài Chrome; TD.3 dọn dữ liệu: usage dưới 50 MB', async ({
    playwright,
  }, info) => {
    const use = info.project.use;
    profile = mkdtempSync(join(tmpdir(), 'faibotic-td-'));
    const before = psList();
    sampler = sampleProcs(500);
    context = await playwright.chromium.launchPersistentContext(profile, {
      ...(use.channel !== undefined ? { channel: use.channel } : {}),
      args: [...(use.launchOptions?.args ?? [])],
      ...(use.baseURL !== undefined ? { baseURL: use.baseURL } : {}),
      locale: 'vi-VN',
      viewport: { width: 1280, height: 900 },
    });
    const page = context.pages()[0] ?? (await context.newPage());
    const errors = watchConsole(page);
    const hf = await installFakeHf(page);
    pinModel(hf, MODEL, SHA, {
      'model.policy.json': readFileSync(join(TINY, 'tiny-act.policy.json')),
      'model.onnx': readFileSync(join(TINY, 'tiny-act.onnx')),
    });

    // Hồ sơ mới thật: kho của trang trống trước khi làm gì.
    await page.goto('/thiet-bi');
    const fresh = await storageUsage(page);
    expect(fresh).toBeLessThan(MB);

    // TD.1.
    await recordThreeAndFinalize(page, REPO);

    // Model ACT: thêm camera đúng tên policy cần, tải từ Hub giả vào Cache Storage, nạp, chạy ngắn rồi dừng.
    await goScreen(page, 'Thiết bị');
    for (const name of ['front', 'wrist']) {
      await page.getByRole('combobox', { name: 'Tên', exact: true }).selectOption(name);
      await page.getByRole('combobox', { name: 'Nguồn camera' }).selectOption('fake');
      await page.getByRole('button', { name: 'Thêm camera' }).click();
      await expect(page.getByTestId(`camera-${name}`)).toBeVisible();
    }
    // Rollout cần phiên rảnh: dừng teleop còn chạy từ lúc ghi.
    await goScreen(page, 'Teleop');
    const stopTeleop = page.getByRole('button', { name: 'Dừng teleop' });
    if ((await stopTeleop.count()) > 0) await stopTeleop.click();
    await expect(page.getByTestId('session-status')).toContainText('Rảnh');
    await goScreen(page, 'Chạy');
    await page.getByLabel('Repo model trên Hugging Face').fill(MODEL);
    await page.getByLabel('Nhánh hoặc commit').fill(SHA);
    await page.getByRole('button', { name: 'Tải model' }).click();
    await expect(page.getByTestId('run-model-phase')).toHaveAttribute('data-phase', 'ready');
    await page.getByRole('button', { name: 'Nạp policy' }).click();
    // Tự kiểm của policy: máy có GPU chạy WebGPU; máy ảo không GPU (adapter phần mềm) chạy wasm (ADR 0013).
    // Máy ảo tải nặng thì chậm, nên chờ lâu hơn mặc định.
    const phase = page.getByTestId('run-policy-phase');
    await expect
      .poll(() => phase.getAttribute('data-phase'), { timeout: 120_000 })
      .toMatch(/^(ready|failed)$/);
    // Cả WebGPU lẫn wasm không đạt ngưỡng chu kỳ cụm (máy quá tải): Platform báo `policy.webgpu_unavailable` đúng
    // như thiết kế. Model vẫn đã nằm trong Cache Storage nên phần đo dung lượng không đổi; ghi chú rồi bỏ bước
    // chạy rollout. Lỗi khác làm test đỏ.
    let rolled = false;
    if ((await phase.getAttribute('data-phase')) === 'failed') {
      const codes = await page
        .locator('[data-code]')
        .evaluateAll((els) => els.map((e) => e.getAttribute('data-code') ?? ''));
      if (!codes.every((c) => c === 'policy.webgpu_unavailable'))
        throw new Error(`nạp policy lỗi: ${codes.join(' | ')}`);
      info.annotations.push({
        type: 'giới hạn',
        description:
          'máy chạy test không chạy kịp policy: đã tải model vào cache, chưa chạy rollout',
      });
      for (const b of await page.getByRole('button', { name: 'Đóng' }).all()) await b.click();
    } else {
      // Màn Chạy nêu EP đang dùng (ADR 0013 mục 5).
      const ep = page.getByTestId('run-policy-ep');
      await expect(ep).toHaveAttribute('data-ep', /^(webgpu|wasm)$/);
      console.log(
        `TD.2 EP: ${await ep.getAttribute('data-ep')} (${(await ep.innerText()).trim()})`,
      );
      await page.getByRole('button', { name: 'Bắt đầu chạy' }).click();
      await expect(page.getByTestId('session-status')).toContainText('Đang chạy policy');
      await page.getByRole('button', { name: 'Dừng', exact: true }).click();
      await expect(page.getByTestId('session-status')).toContainText('Rảnh');
      rolled = true;
    }
    console.log(
      `TD.2 rollout trên twin: ${rolled ? 'đã chạy' : 'bỏ qua (máy không chạy kịp policy)'}`,
    );
    expect(hf.urls.every((u) => new URL(u).pathname.includes(MODEL))).toBe(true);

    // TD.2: đo trước khi chạy bước Python (bước đó là của bộ chạy test, không phải của trang).
    const { seen: after, samples } = await sampler.stop();
    sampler = null;
    const procs = diffProcs(before, after, profile);
    const td2 = await storageDetails(page);
    console.log(
      `TD.2 usage=${mb(td2['usage'] ?? 0)} (${td2['usage'] ?? 0} B) chi tiết=${JSON.stringify(td2)}; ` +
        `tiến trình mới (${samples} mẫu ps): Chrome ${procs.chrome.length}, ngoài Chrome ${procs.foreign.length}, việc khác của máy ${procs.other}`,
    );
    expect(td2['usage'] ?? Infinity).toBeLessThan(GB);
    expect(procs.chrome.length).toBeGreaterThan(0);
    expect(procs.foreign.map((p) => `${p.pid} ${p.args}`)).toEqual([]);

    // Dataset ghi trong hồ sơ này vẫn load được bằng LeRobotDataset 0.6.1 (cần COMPAT_PYTHON).
    const out = info.outputPath('dataset');
    await exportOpfs(page, REPO, out);
    const res = lerobotLoad(out, REPO, 3);
    console.log(`TD.2 ${res.trim()}`);
    if (!res.startsWith('bỏ qua')) expect(JSON.parse(res)).toMatchObject({ ok: true });

    // TD.3: dọn dataset ở màn Dataset.
    await goScreen(page, 'Dataset');
    await page.getByRole('button', { name: `Dọn dữ liệu ${REPO}` }).click();
    await page.getByTestId('clear-confirm').getByRole('button', { name: 'Dọn dữ liệu' }).click();
    // Dataset duy nhất bị dọn: màn về trạng thái trống mà vẫn báo đã dọn.
    await expect(page.getByTestId('clear-done')).toContainText(REPO, { timeout: 30_000 });
    await expect(page.getByTestId(`storage-row-${REPO}`)).toHaveCount(0);
    // Chrome cập nhật số dung lượng sau khi xoá xong trên đĩa: chờ tới khi xuống dưới ngưỡng.
    await expect.poll(() => storageUsage(page), { timeout: 15_000 }).toBeLessThan(50 * MB);
    const td3 = await storageDetails(page);
    console.log(
      `TD.3 usage=${mb(td3['usage'] ?? 0)} (${td3['usage'] ?? 0} B) chi tiết=${JSON.stringify(td3)}`,
    );
    expect(errors).toEqual([]);
  });
});
