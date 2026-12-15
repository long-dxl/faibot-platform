// SPDX-License-Identifier: Apache-2.0
// Platform bản dùng thử (`PLATFORM_APP=1`, base /platform/app/) trên bản build tĩnh, runtime thật với robot ảo:
// - SO-101: kết nối → calibrate → teleop → ghi dataset vào OPFS → train dry-run → chạy policy mẫu;
// - Faibot M1 bản gọn trạm bàn: kết nối → calibrate → teleop → ghi → train dry-run; màn Chạy nêu chưa chạy được;
// - Faibot M1 bản gọn di động: kết nối → calibrate → teleop (đế khoá như plugin thật).
// Mỗi test: không request nào ra ngoài origin, không vi phạm CSP, không lỗi console; axe 0 lỗi serious/critical và
// không tràn ngang ở từng màn, 1280 và 390 px, sáng và tối. Header của preview đúng header giao cho web.
// Chạy: E2E_PLATFORM=1 E2E_BROWSERS=chromium pnpm exec playwright test (bản build: tooling/platform-app.sh).
import { expect, test, type Page } from '@playwright/test';
import { platformAppHeaders } from '../../../../tooling/platform-app.ts';
import {
  expectNoOverflow,
  expectNoSeriousA11y,
  goScreen,
  recordEpisode,
  shot,
  watchConsole,
} from '../helpers.ts';

type Scheme = 'light' | 'dark';

/**
 * Gác mạng cho cả context: ghi mọi request (kể cả từ worker) ra ngoài origin và mọi vi phạm CSP của trang.
 * Trả hàm kiểm ở cuối test.
 */
async function guard(page: Page): Promise<() => Promise<void>> {
  const origin = new URL(test.info().project.use.baseURL ?? '').origin;
  const outside: string[] = [];
  page.context().on('request', (r) => {
    const u = r.url();
    if (!u.startsWith(`${origin}/`) && !/^(?:blob|data):/.test(u)) outside.push(u);
  });
  await page.addInitScript(() => {
    const w = window as unknown as { __csp: string[] };
    w.__csp = [];
    document.addEventListener('securitypolicyviolation', (e) =>
      w.__csp.push(`${e.effectiveDirective} ${e.blockedURI}`),
    );
  });
  const errors = watchConsole(page);
  return async () => {
    expect(outside, 'request ra ngoài origin').toEqual([]);
    expect(await page.evaluate(() => (window as unknown as { __csp: string[] }).__csp)).toEqual([]);
    expect(errors).toEqual([]);
  };
}

async function view(page: Page, width: number, scheme: Scheme): Promise<void> {
  await page.setViewportSize({ width, height: 900 });
  await page.emulateMedia({ colorScheme: scheme });
}

/** Phần tử vượt mép phải ngoài thanh màn (thanh màn tự cuộn ngang ở màn hẹp), để biết chỗ sửa khi tràn. */
async function wide(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const w = document.documentElement.clientWidth;
    return [...document.querySelectorAll('main *, header *')]
      .filter((e) => e.getBoundingClientRect().right > w + 1)
      .filter((e) => ![...e.children].some((c) => c.getBoundingClientRect().right > w + 1))
      .slice(0, 5)
      .map((e) => `${e.tagName.toLowerCase()} "${(e.textContent ?? '').slice(0, 40)}"`);
  });
}

async function a11y(page: Page, name: string): Promise<void> {
  await expectNoSeriousA11y(page);
  const over = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  if (over > 0) expect(await wide(page), `tràn ngang ${over}px`).toEqual([]);
  await expectNoOverflow(page);
  await shot(page, `platform-${name}`);
}

/** Màn Thiết bị: lời báo bản dùng thử, không có nguồn Cổng USB. */
async function openDevices(page: Page): Promise<void> {
  await page.goto('thiet-bi');
  await expect(page).toHaveURL(/\/platform\/app\/thiet-bi$/);
  await expect(page.getByTestId('trial-notice')).toContainText(
    'Platform chạy hoàn toàn trên máy bạn',
  );
  await expect(page.getByTestId('trial-notice')).toContainText('không gửi dữ liệu ra ngoài');
  await expect(page.getByRole('radio', { name: 'Cổng USB' })).toHaveCount(0);
  await expect(page.getByTestId('trial-virtual-only').first()).toBeVisible();
}

async function addCamera(page: Page, name: string, source: 'fake' | 'usb'): Promise<void> {
  await page.getByRole('combobox', { name: 'Tên', exact: true }).selectOption(name);
  await page.getByRole('combobox', { name: 'Nguồn camera' }).selectOption(source);
  await page.getByRole('button', { name: 'Thêm camera' }).click();
  await expect(page.getByTestId(`camera-${name}`)).toBeVisible();
}

/** Ghi một episode rồi lưu và chốt dataset; kiểm meta/info.json nằm trong OPFS. */
async function recordAndFinalize(page: Page, repoId: string, task: string): Promise<void> {
  await page.getByLabel('Tên dataset trên Hugging Face').fill(repoId);
  await page.getByRole('button', { name: 'Mở dataset' }).click();
  await expect(page.getByTestId('record-phase')).toHaveAttribute('data-phase', 'ready', {
    timeout: 15_000,
  });
  await page.getByRole('button', { name: 'Bắt đầu teleop' }).click();
  await expect(page.getByTestId('session-status')).toContainText('Đang teleop');
  await recordEpisode(page, task, 20);
  await page.getByRole('button', { name: 'Dừng và lưu' }).click();
  await expect(page.getByTestId('record-saved')).toContainText('1 episode', { timeout: 60_000 });
  await page.getByRole('button', { name: 'Chốt dataset' }).click();
  await expect(page.getByTestId('record-phase')).toHaveAttribute('data-phase', 'closed', {
    timeout: 15_000,
  });
  const info = await page.evaluate(async (id) => {
    let dir = await navigator.storage.getDirectory();
    for (const p of ['datasets', ...id.split('/'), 'meta']) dir = await dir.getDirectoryHandle(p);
    return JSON.parse(await (await (await dir.getFileHandle('info.json')).getFile()).text()) as {
      total_episodes: number;
    };
  }, repoId);
  expect(info.total_episodes).toBe(1);
}

/** Chốt dataset không dừng teleop: dừng ở màn Teleop để màn Chạy nhận lệnh. */
async function stopTeleop(page: Page): Promise<void> {
  await goScreen(page, 'Teleop');
  await page.getByRole('button', { name: 'Dừng teleop' }).click();
  await expect(page.getByTestId('session-status')).toContainText('Rảnh');
}

/** Màn Dataset: không có tải lên; màn Train: dry-run trên dataset vừa chốt. */
async function datasetAndDryRun(page: Page, repoId: string, robot: string, tag: string) {
  await goScreen(page, 'Dataset');
  await expect(page.getByTestId('upload-off').first()).toContainText(
    'không tải dữ liệu lên Hugging Face',
  );
  await expect(page.getByText('Đăng nhập Hugging Face')).toHaveCount(0);
  await goScreen(page, 'Train');
  await expect(page.getByTestId('train-dry-run-note')).toContainText('Dry-run');
  await expect(page.getByTestId('train-dry-run-note')).toContainText(
    'không có model nào được train',
  );
  await expect(page.getByLabel('Token fine-grained')).toHaveCount(0);
  await page.getByLabel('Dataset trên máy').selectOption(repoId);
  await page.getByRole('button', { name: 'Chạy dry-run' }).click();
  const result = page.getByTestId('train-dry-run-result');
  await expect(result).toHaveAttribute('data-state', 'ok');
  await expect(result).toContainText('Dry-run đạt');
  await expect(result).toContainText('Job không được gửi');
  await expect(result).toContainText(robot);
  await result.getByText('Yêu cầu job sẽ gửi').click();
  await expect(page.getByTestId('train-dry-run-body')).toContainText(
    `"FAIBOTIC_DATASET": "${repoId}"`,
  );
  await expect(page.getByTestId('train-dry-run-body')).toContainText('bản dùng thử không có token');
  await a11y(page, `train-${tag}`);
}

/** Calibrate kiểu SO-101 cho tay đang chọn trên robot ảo (tay ảo tự quét từng khớp). */
async function calibrateSo101(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Bắt đầu calibrate' }).click();
  await page.getByRole('button', { name: 'Đã đỡ tay, bắt đầu' }).click();
  await page.getByRole('button', { name: 'Đã đặt giữa, ghi vị trí' }).click();
  await page.getByRole('button', { name: 'Bắt đầu ghi' }).click();
  await expect(page.locator('tr[data-motor] .level-ok')).toHaveCount(5, { timeout: 40_000 });
  await page.getByRole('button', { name: 'Dừng ghi' }).click();
  await page.getByRole('button', { name: 'Lưu calibration' }).click();
  await expect(page.getByRole('heading', { level: 2, name: 'Kết quả calibrate' })).toBeVisible();
}

test('header của bản dùng thử khớp header giao cho web; connect-src chỉ chính origin', async ({
  request,
}) => {
  const res = await request.get('thiet-bi');
  expect(res.status()).toBe(200);
  const want = platformAppHeaders();
  for (const [k, v] of Object.entries(want)) expect(res.headers()[k.toLowerCase()]).toBe(v);
  const csp = want['Content-Security-Policy'] ?? '';
  expect(csp).toContain("connect-src 'self';");
  expect(csp).not.toMatch(/huggingface|hf\.co|hf\.jobs|ts\.net|ws:|wss:|https?:/);
  expect(want['Permissions-Policy']).toContain('serial=()');
  // Policy mẫu và giấy phép nằm trong bản build, cùng origin.
  expect((await request.get('demo/policy-mau/model.policy.json')).status()).toBe(200);
});

test('chọn robot: chỉ SO-101; không có Faibot M1 hay M1 bản gọn, không tải lưới M1', async ({
  page,
}) => {
  const glb: string[] = [];
  page.on('request', (r) => {
    if (/\.glb(?:\?|$)/.test(r.url())) glb.push(new URL(r.url()).pathname);
  });
  await view(page, 1280, 'light');
  await openDevices(page);
  await expect(page.getByRole('radio', { name: LITE, exact: true })).toHaveCount(0);
  await expect(page.getByRole('radio', { name: 'Faibot M1', exact: true })).toHaveCount(0);
  expect(glb.filter((p) => /\/m1-[^/]*\.glb$/.test(p))).toEqual([]);
});

for (const [width, scheme] of [
  [1280, 'light'],
  [390, 'dark'],
] as const) {
  test(`SO-101 ${width}px ${scheme}: kết nối, calibrate, teleop, ghi OPFS, train dry-run, policy mẫu`, async ({
    page,
  }) => {
    test.setTimeout(240_000);
    const check = await guard(page);
    await view(page, width, scheme);
    await openDevices(page);
    for (const role of ['follower', 'leader'] as const) {
      const card = page.getByTestId(`arm-${role}`);
      await card.getByRole('button', { name: /^Kết nối/ }).click();
      await expect(card.getByTestId(`arm-${role}-status`)).toContainText('Đã kết nối');
    }
    await addCamera(page, 'front', 'fake');
    await addCamera(page, 'wrist', 'fake');
    await a11y(page, `so101-thiet-bi-${width}-${scheme}`);

    // Calibrate follower trên giao diện; leader dùng calibration mẫu cho nhanh.
    await goScreen(page, 'Calibrate');
    await calibrateSo101(page);
    await a11y(page, `so101-calibrate-${width}-${scheme}`);
    await goScreen(page, 'Thiết bị');
    await page
      .getByTestId('arm-leader')
      .getByRole('button', { name: 'Dùng calibration mẫu' })
      .click();
    await expect(page.getByTestId('arm-leader-status')).toContainText('Sẵn sàng');
    await expect(page.getByTestId('arm-follower-status')).toContainText('Sẵn sàng');

    await goScreen(page, 'Teleop');
    await page.getByRole('button', { name: 'Bắt đầu teleop' }).click();
    await expect(page.getByTestId('session-status')).toContainText('Đang teleop');
    await a11y(page, `so101-teleop-${width}-${scheme}`);
    await page.getByRole('button', { name: 'Dừng teleop' }).click();
    await expect(page.getByTestId('session-status')).toContainText('Rảnh');

    await goScreen(page, 'Ghi dữ liệu');
    const repoId = `lab-robot/thu-so101-${width}`;
    await recordAndFinalize(page, repoId, 'Gắp khối đặt vào hộp');
    await a11y(page, `so101-ghi-${width}-${scheme}`);
    await stopTeleop(page);
    await datasetAndDryRun(page, repoId, 'so_follower', `so101-${width}-${scheme}`);

    // Policy mẫu: ghi rõ là mẫu, không phải đã train; tải từ chính origin, nạp, chạy, dừng.
    await goScreen(page, 'Chạy');
    await expect(page.getByLabel('Repo model trên Hugging Face')).toHaveCount(0);
    await expect(page.getByTestId('run-sample-note')).toContainText(
      'policy mẫu, không phải policy đã train',
    );
    await page.getByRole('button', { name: 'Dùng policy mẫu' }).click();
    await expect(page.getByTestId('run-model-phase')).toHaveAttribute('data-phase', 'ready');
    await expect(page.getByTestId('run-spec')).toContainText('faibotic/policy-mau');
    await page.getByRole('button', { name: 'Nạp policy' }).click();
    await expect(page.getByTestId('run-policy-phase')).toHaveAttribute('data-phase', 'ready', {
      timeout: 60_000,
    });
    await page.getByRole('button', { name: 'Bắt đầu chạy' }).click();
    await expect(page.getByTestId('session-status')).toContainText('Đang chạy policy');
    await a11y(page, `so101-chay-${width}-${scheme}`);
    await page.getByRole('button', { name: 'Dừng', exact: true }).click();
    await expect(page.getByTestId('session-status')).toContainText('Rảnh');
    await check();
  });
}

const LITE = 'Faibot M1 bản gọn';
// M1 bản gọn tạm ẩn khỏi bản công khai (25/11); các ca test.skip dưới bật lại khi thêm lại.

async function connectLite(page: Page, station: 'Trạm bàn' | 'Robot di động', servos: number) {
  await openDevices(page);
  const f = page.getByTestId('arm-follower');
  await f.getByRole('radio', { name: LITE }).check();
  await f.getByTestId('m1lite-station').getByRole('radio', { name: station }).check();
  await f.getByRole('button', { name: new RegExp(`^Kết nối tay follower ${LITE}`) }).click();
  await expect(f.getByTestId('arm-follower-status')).toContainText('Đã kết nối');
  await expect(f.getByTestId('servo-table').locator('tbody tr')).toHaveCount(servos);
}

async function calibrateLite(page: Page): Promise<void> {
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
}

for (const [width, scheme] of [
  [1280, 'dark'],
  [390, 'light'],
] as const) {
  test.skip(`M1 bản gọn trạm bàn ${width}px ${scheme}: kết nối, calibrate, teleop, ghi OPFS, train dry-run`, async ({
    page,
  }) => {
    test.setTimeout(240_000);
    const check = await guard(page);
    await view(page, width, scheme);
    await connectLite(page, 'Trạm bàn', 12);
    for (const name of ['forward', 'wrist_left', 'wrist_right']) await addCamera(page, name, 'usb');
    await a11y(page, `m1lite-tram-ban-thiet-bi-${width}-${scheme}`);

    await calibrateLite(page);
    await a11y(page, `m1lite-tram-ban-calibrate-${width}-${scheme}`);

    await goScreen(page, 'Teleop');
    await expect(page.getByTestId('base-state')).toHaveCount(0);
    await page.getByRole('button', { name: 'Bắt đầu teleop' }).click();
    await expect(page.getByTestId('session-status')).toContainText('Đang teleop');
    await page.keyboard.down('2');
    await page.waitForTimeout(400);
    await page.keyboard.up('2');
    await a11y(page, `m1lite-tram-ban-teleop-${width}-${scheme}`);
    await page.getByRole('button', { name: 'Dừng teleop' }).click();
    await expect(page.getByTestId('session-status')).toContainText('Rảnh');

    await goScreen(page, 'Ghi dữ liệu');
    for (const name of ['forward', 'wrist_left', 'wrist_right'])
      await expect(page.getByTestId(`record-camera-size-${name}`)).toHaveText('640×480', {
        timeout: 15_000,
      });
    const repoId = `lab-robot/thu-m1-tram-ban-${width}`;
    await recordAndFinalize(page, repoId, 'Gắp khối trên bàn');
    await a11y(page, `m1lite-tram-ban-ghi-${width}-${scheme}`);
    await stopTeleop(page);
    await datasetAndDryRun(page, repoId, 'faibot_m1_lite_tram_ban', `m1lite-${width}-${scheme}`);

    // Policy mẫu chỉ có chữ ký SO-101: màn Chạy nêu rõ chưa chạy được với bản gọn.
    await goScreen(page, 'Chạy');
    await expect(page.getByTestId('run-locked')).toBeVisible();
    await a11y(page, `m1lite-chay-${width}-${scheme}`);
    await check();
  });
}

test.skip('M1 bản gọn di động 1280px sáng: kết nối, calibrate, teleop, đế khoá như plugin thật', async ({
  page,
}) => {
  test.setTimeout(180_000);
  const check = await guard(page);
  await view(page, 1280, 'light');
  await connectLite(page, 'Robot di động', 16);
  await calibrateLite(page);
  await goScreen(page, 'Teleop');
  await page.getByRole('button', { name: 'Bắt đầu teleop' }).click();
  await expect(page.getByTestId('session-status')).toContainText('Đang teleop');
  await expect(page.getByTestId('base-state').getByTestId('base-locked')).toHaveText('Đế khoá');
  await a11y(page, 'm1lite-di-dong-teleop-1280-light');
  await page.getByRole('button', { name: 'Dừng teleop' }).click();
  await expect(page.getByTestId('session-status')).toContainText('Rảnh');
  await check();
});

test('chữ trên màn: không ghép thành "Faibotic Platform", không nhắc Faibot M1 ở bản công khai', async ({
  page,
}) => {
  await view(page, 1280, 'light');
  await openDevices(page);
  for (const path of [
    'thiet-bi',
    'kiem-tra',
    'calibrate',
    'teleop',
    'ghi-du-lieu',
    'dataset',
    'train',
    'chay',
  ]) {
    await page.goto(`/platform/app/${path}`);
    const text = await page.evaluate(() => document.body.innerText);
    expect(text, path).not.toMatch(/Faibotic\s*Platform/);
    expect(text, path).not.toContain('Faibot M1');
    expect(text, path).not.toContain('qua cổng USB');
  }
});
