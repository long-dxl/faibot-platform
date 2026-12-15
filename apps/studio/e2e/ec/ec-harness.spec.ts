// SPDX-License-Identifier: Apache-2.0
// Tự kiểm bộ chèn lỗi e2e (./inject.ts) trên Studio với robot ảo, và test mẫu EC.P.1 ở tầng giao diện. Ca EC.* đầy
// đủ (câu báo, khôi phục) nằm ở e2e/ec-platform.spec.ts của nhóm Platform.
import { expect, test, type Page } from '@playwright/test';
import { connectVirtual, goScreen, watchConsole } from '../helpers.ts';
import {
  EC,
  WorkerHeapProbe,
  cameraDisconnect,
  cameraFreeze,
  cameraStats,
  ec,
  freezePage,
  installCameraControl,
  pageHeap,
  reportRealClock,
  setTabHidden,
  storageQuota,
  timeToUi,
  unplugUsb,
} from './inject.ts';

async function teleop(page: Page): Promise<void> {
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
  await page.getByRole('button', { name: 'Bắt đầu teleop' }).click();
  await expect(page.getByTestId('session-status')).toContainText('Đang teleop');
}

async function addUsbCamera(page: Page, name = 'up'): Promise<void> {
  await page.getByRole('combobox', { name: 'Tên', exact: true }).selectOption(name);
  await page.getByRole('combobox', { name: 'Nguồn camera' }).selectOption('usb');
  await page.getByRole('button', { name: 'Thêm camera' }).click();
  await expect(page.getByTestId(`camera-${name}-fps`)).toContainText(/[12]\d fps|30 fps/, {
    timeout: 10_000,
  });
}

test.describe('ec.harness e2e', () => {
  test.use({ viewport: { width: 1280, height: 900 } });

  test(
    ec('EC.P.1', 'rút USB follower ảo giữa teleop: giao diện báo lỗi, đo đồng hồ thật (đối chứng)'),
    async ({ page }) => {
      const errors = watchConsole(page);
      await teleop(page);
      const ms = await timeToUi(
        () => unplugUsb(page, 'follower'),
        () => expect(page.getByTestId('session-status')).toContainText('Có lỗi'),
      );
      // Một mẫu (gồm cả thao tác đổi màn): chỉ để ghi; số chuẩn đo ở rig đồng hồ ảo.
      console.info(reportRealClock('EC.P.1 e2e', [ms]));
      expect(errors).toEqual([]);
    },
  );

  // Chưa đạt: bọc MediaStreamTrackProcessor ở main thread làm camera tụt còn 2 fps (luồng chuyển sang camera.worker).
  // Lane P làm lại bằng phương án dự phòng (camera giả từ canvas captureStream) rồi gỡ fixme.
  test.fixme('ec.harness.camera: đóng băng camera bỏ khung, ngắt camera hiện "Camera bị ngắt"', async ({
    page,
  }) => {
    await installCameraControl(page);
    await page.goto('/thiet-bi');
    await addUsbCamera(page);
    const a = await cameraStats(page);
    expect(a.seen).toBeGreaterThan(0);
    await cameraFreeze(page, 1_000);
    await page.waitForTimeout(1_200);
    const b = await cameraStats(page);
    expect(b.dropped - a.dropped).toBeGreaterThan(10);
    expect(await cameraDisconnect(page)).toBe(1);
    await expect(page.getByTestId('camera-up')).toContainText('Camera bị ngắt');
  });

  test('ec.harness.storage: giới hạn kho áp ở trang và worker; estimate báo hết chỗ', async ({
    page,
  }) => {
    await page.goto('/thiet-bi');
    await connectVirtual(page, 'follower');
    const refused = await storageQuota(page, 0, 1_000_000);
    const est = await page.evaluate(() => navigator.storage.estimate());
    expect(est.quota).toBe(1_000_000);
    expect(est.usage).toBe(1_000_000);
    // Ghi OPFS ngay ở trang bị từ chối đúng kiểu lỗi.
    const name = await page.evaluate(async () => {
      const root = await navigator.storage.getDirectory();
      const f = await root.getFileHandle('ec-quota-probe', { create: true });
      const w = await f.createWritable();
      try {
        await w.write(new Uint8Array(16));
        return 'ghi được';
      } catch (e) {
        return (e as DOMException).name;
      } finally {
        await w.abort().catch(() => undefined);
        await root.removeEntry('ec-quota-probe').catch(() => undefined);
      }
    });
    expect(name).toBe('QuotaExceededError');
    expect(await refused()).toBeGreaterThanOrEqual(1);
    await storageQuota(page, null);
  });

  test('ec.harness.lifecycle: ẩn tab, đóng băng trang 1,5 s rồi mở lại; trang vẫn phản hồi', async ({
    page,
  }) => {
    await page.goto('/thiet-bi');
    await setTabHidden(page, true);
    expect(await page.evaluate(() => document.visibilityState)).toBe('hidden');
    await setTabHidden(page, false);
    const t0 = await page.evaluate(() => performance.now());
    await freezePage(page, 1_500);
    const t1 = await page.evaluate(() => performance.now());
    expect(t1 - t0).toBeGreaterThanOrEqual(1_400);
    await connectVirtual(page, 'follower');
  });

  test('ec.harness.heap: đo heap trang và heap từng dedicated worker qua CDP', async ({ page }) => {
    await page.goto('/thiet-bi');
    const probe = await WorkerHeapProbe.open(page);
    try {
      await teleop(page);
      await expect.poll(() => probe.urls().length, { timeout: 10_000 }).toBeGreaterThan(0);
      const heaps = await probe.sample();
      const page0 = await pageHeap(page);
      console.info(
        `ec.harness.heap: trang ${(page0 / 1e6).toFixed(1)} MB; worker ${Object.entries(heaps)
          .map(([k, v]) => `${k} ${(v / 1e6).toFixed(1)} MB`)
          .join(', ')} (ngưỡng soak +${EC.memGrowthMax * 100}%)`,
      );
      expect(page0).toBeGreaterThan(0);
      expect(Object.values(heaps).every((v) => v > 0)).toBe(true);
    } finally {
      await probe.close();
    }
  });
});
