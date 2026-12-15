// SPDX-License-Identifier: Apache-2.0
// WP-405 màn Train trên Hugging Face giả (fake-hf.ts, không gọi mạng thật): dán token tổ chức, ước chi phí trước
// khi chạy, xác nhận chi, tạo job, theo dõi pha, bước, loss và log, lỗi kịch bản job trong log, huỷ có xác nhận.
// T4.4: token không nằm trong localStorage, sessionStorage, IndexedDB, DOM hay console. T4.6 (phần giao diện):
// 402, 403, thiếu quyền ra câu tiếng Việt chỉ đúng cách sửa. TUI.1 ở 1280/1024/390 px sáng/tối; TUI.2 bằng bàn phím.
// WP-U01: danh sách job có trạng thái đang tải, rỗng và đọc lỗi (tải lại được).
import { expect, test, type Page } from '@playwright/test';
import { expectNoOverflow, expectNoSeriousA11y, shot, watchConsole } from './helpers.ts';
import { FAKE_ORG_TOKEN, installFakeHf, type FakeHf } from './fake-hf.ts';

async function signIn(page: Page, org = 'lab-robot', token = FAKE_ORG_TOKEN): Promise<void> {
  await page.getByLabel('Tên tổ chức trên Hugging Face').fill(org);
  await page.getByLabel('Token fine-grained').fill(token);
  await page.getByRole('button', { name: 'Dùng token' }).click();
}

async function fillForm(page: Page, dataset = 'lab-robot/gap-khoi'): Promise<void> {
  await page.getByLabel('Dataset trên Hugging Face').fill(dataset);
  await expect(page.getByLabel('Repo nhận model')).toHaveValue('lab-robot/act-gap-khoi');
  await expect(page.getByTestId('train-cost')).toContainText('0,27 USD');
  await page.getByRole('checkbox', { name: /Đồng ý chi tối đa 0,27 USD/ }).check();
}

function lastJob(hf: FakeHf) {
  const all = [...hf.jobs.jobs.values()];
  const j = all.at(-1);
  if (j === undefined) throw new Error('chưa có job');
  return j;
}

/** Mọi chuỗi trong localStorage, sessionStorage, IndexedDB (tên và nội dung) và DOM. */
async function browserState(page: Page): Promise<string> {
  return page.evaluate(async () => {
    const out: string[] = [document.documentElement.outerHTML];
    for (const s of [localStorage, sessionStorage]) {
      for (let i = 0; i < s.length; i++) {
        const k = s.key(i) ?? '';
        out.push(k, s.getItem(k) ?? '');
      }
    }
    for (const info of await indexedDB.databases()) {
      if (info.name === undefined) continue;
      const db = await new Promise<IDBDatabase>((res, rej) => {
        const r = indexedDB.open(info.name as string);
        r.onsuccess = () => res(r.result);
        r.onerror = () => rej(r.error ?? new Error('indexedDB'));
      });
      for (const store of db.objectStoreNames) {
        const all = await new Promise<unknown[]>((res, rej) => {
          const r = db.transaction(store).objectStore(store).getAll();
          r.onsuccess = () => res(r.result);
          r.onerror = () => rej(r.error ?? new Error('indexedDB'));
        });
        out.push(info.name, JSON.stringify(all));
      }
      db.close();
    }
    return out.join('\n');
  });
}

/** Host khác Studio (localhost, 127.0.0.1) và Hugging Face mà trang đã gọi. */
function watchHosts(page: Page): Set<string> {
  const foreign = new Set<string>();
  page.on('request', (r) => {
    const u = new URL(r.url());
    if (u.protocol === 'data:' || u.protocol === 'blob:') return;
    if (['localhost', '127.0.0.1', 'huggingface.co'].includes(u.hostname)) return;
    foreign.add(u.host);
  });
  return foreign;
}

test.describe('màn Train trên Hugging Face giả', () => {
  test.use({ viewport: { width: 1280, height: 900 } });

  test('đăng nhập token, ước chi phí, tạo job, log và loss, lỗi trong log, huỷ; token không rò (T4.4)', async ({
    page,
  }) => {
    const errors = watchConsole(page);
    const foreign = watchHosts(page);
    const logs: string[] = [];
    page.on('console', (m) => logs.push(m.text()));
    const hf = await installFakeHf(page);
    await page.goto('/train');
    await expect(
      page.getByRole('heading', { level: 2, name: 'Đăng nhập Hugging Face' }),
    ).toBeVisible();

    await signIn(page);
    await expect(page.getByTestId('hub-namespace')).toHaveText('lab-robot');
    await expect(page.getByLabel('Token fine-grained')).toHaveCount(0);

    // Chưa đồng ý mức chi thì không tạo job.
    await page.getByLabel('Dataset trên Hugging Face').fill('lab-robot/gap-khoi');
    await expect(page.getByTestId('train-cost')).toContainText('0,27 USD');
    await expect(page.getByTestId('train-cost')).toContainText('40 phút');
    await page.getByRole('button', { name: 'Tạo job train' }).click();
    await expect(page.getByText('Đánh dấu đồng ý mức chi tối đa')).toBeVisible();
    expect(hf.jobs.jobs.size).toBe(0);

    // Đổi loại máy: giá đổi, phải đồng ý lại.
    await page.getByLabel('Loại máy').selectOption('a10g-small');
    await expect(page.getByTestId('train-cost')).toContainText('0,67 USD');
    await page.getByLabel('Loại máy').selectOption('t4-small');
    await fillForm(page);
    await shot(page, 'train-form');
    await page.getByRole('button', { name: 'Tạo job train' }).click();

    const panel = page.getByTestId('train-job');
    await expect(panel.getByTestId('train-stage')).toHaveText('Đang chờ máy');
    const job = lastJob(hf);
    expect(job.namespace).toBe('lab-robot');
    expect(job.body['timeoutSeconds']).toBe(2400);
    expect(job.body['flavor']).toBe('t4-small');
    // Token chỉ đi trong secrets của job, không trong lệnh, biến môi trường hay nhãn.
    expect((job.body['secrets'] as Record<string, string>)['HF_TOKEN']).toBe(FAKE_ORG_TOKEN);
    const { secrets: _s, ...rest } = job.body;
    expect(JSON.stringify(rest)).not.toContain(FAKE_ORG_TOKEN);

    hf.jobs.setStage(job.id, 'RUNNING');
    hf.jobs.appendLog(
      job.id,
      'lerobot.__version__ == 0.6.1',
      'step:100 smpl:800 ep:3 epch:0.5 loss:1.250 grdn:3.1',
      'step:200 smpl:1K ep:6 epch:1.0 loss:0.500 grdn:2.0',
    );
    await expect(panel.getByTestId('train-stage')).toHaveText('Đang chạy', { timeout: 15_000 });
    await expect(panel.getByTestId('train-last-loss')).toHaveText('0,500', { timeout: 15_000 });
    await expect(panel.getByTestId('train-step')).toHaveText('200 / 5000');
    await expect(panel.getByTestId('train-log')).toContainText('lerobot.__version__ == 0.6.1');
    await expect(panel.getByTestId('train-loss-chart')).toHaveAttribute(
      'aria-label',
      /Loss từ 1,250 ở bước 100 còn 0,500 ở bước 200/,
    );
    await shot(page, 'train-dang-chay');

    // Huỷ: hỏi lại; "Để job chạy tiếp" giữ job.
    await panel.getByRole('button', { name: 'Huỷ job' }).click();
    const confirm = page.getByRole('alertdialog', { name: 'Huỷ job train?' });
    await expect(confirm.getByRole('button', { name: 'Huỷ job' })).toBeFocused();
    await confirm.getByRole('button', { name: 'Để job chạy tiếp' }).click();
    expect(hf.jobs.jobs.get(job.id)?.stage).toBe('RUNNING');
    await panel.getByRole('button', { name: 'Huỷ job' }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Huỷ job' }).click();
    await expect(panel.getByTestId('train-stage')).toHaveText('Đã huỷ');
    expect(hf.jobs.jobs.get(job.id)?.stage).toBe('CANCELED');

    // Job thứ hai: kịch bản job dừng vì dataset sai bản, Platform hiện mã lỗi bằng tiếng Việt.
    await fillForm(page);
    await page.getByRole('button', { name: 'Tạo job train' }).click();
    await expect(page.getByTestId('train-jobs').locator('tbody tr')).toHaveCount(2);
    const job2 = lastJob(hf);
    expect(job2.id).not.toBe(job.id);
    hf.jobs.setStage(job2.id, 'RUNNING');
    hf.jobs.appendLog(job2.id, 'FAIBOTIC_ERROR train.dataset_version found=v2.1');
    hf.jobs.setStage(job2.id, 'ERROR', 'Job failed');
    await expect(page.getByTestId('train-log-error')).toContainText(
      'Dataset không đúng định dạng LeRobot v3.0',
      { timeout: 15_000 },
    );
    await expect(page.getByTestId('train-stage')).toHaveText('Lỗi', { timeout: 15_000 });

    // Xem lại job đầu trong danh sách.
    await page.getByRole('button', { name: `Xem job ${job.id}` }).click();
    await expect(page.getByTestId('train-stage')).toHaveText('Đã huỷ');

    // T4.4: token không nằm ở đâu trong trình duyệt ngoài bộ nhớ của HubAuth.
    const state = await browserState(page);
    expect(state).not.toContain(FAKE_ORG_TOKEN);
    expect(logs.join('\n')).not.toContain(FAKE_ORG_TOKEN);
    expect(hf.urls.every((u) => !u.includes(FAKE_ORG_TOKEN))).toBe(true);
    expect([...foreign]).toEqual([]);
    expect(errors).toEqual([]);

    // Đăng xuất: quay về form đăng nhập; tải lại trang cũng mất phiên.
    await page.getByRole('button', { name: 'Đăng xuất' }).click();
    await expect(page.getByRole('button', { name: 'Dùng token' })).toBeVisible();
  });

  for (const [grant, title] of [
    [402, 'Tài khoản Hugging Face hết credit'],
    [403, 'Không có quyền ghi vào tổ chức này'],
  ] as const) {
    test(`tạo job bị ${grant}: câu tiếng Việt, không có job`, async ({ page }) => {
      const hf = await installFakeHf(page, 'lab-robot', grant);
      await page.goto('/train');
      await signIn(page);
      await fillForm(page);
      await page.getByRole('button', { name: 'Tạo job train' }).click();
      await expect(page.getByTestId('train-error')).toContainText(title);
      expect(hf.jobs.jobs.size).toBe(0);
    });
  }

  test('T4.4 nhánh lỗi: Hub trả 401 có chuỗi giống token, token không lọt ra giao diện hay storage', async ({
    page,
  }) => {
    const logs: string[] = [];
    page.on('console', (m) => logs.push(m.text()));
    const foreign = watchHosts(page);
    const hf = await installFakeHf(page);
    await page.goto('/train');
    await signIn(page);
    await expect(page.getByTestId('hub-namespace')).toHaveText('lab-robot');
    await fillForm(page);
    // Token bị thu hồi giữa chừng; thân trả lời 401 lặp lại token (như vài proxy hay máy chủ lỗi làm).
    hf.inject = (method, path) =>
      method === 'POST' && path.startsWith('/api/jobs/')
        ? {
            status: 401,
            body: JSON.stringify({ error: `Invalid credentials: ${FAKE_ORG_TOKEN}` }),
          }
        : null;
    await page.getByRole('button', { name: 'Tạo job train' }).click();
    const err = page.getByTestId('train-error');
    await expect(err).toContainText('Token Hugging Face không còn hiệu lực');
    await expect(err).toContainText('hub.unauthorized');
    expect(hf.jobs.jobs.size).toBe(0);
    expect(await browserState(page)).not.toContain(FAKE_ORG_TOKEN);
    expect(logs.join('\n')).not.toContain(FAKE_ORG_TOKEN);
    expect([...foreign]).toEqual([]);
  });

  test('token thiếu quyền Jobs: báo đúng quyền thiếu, không giữ token', async ({ page }) => {
    const hf = await installFakeHf(page);
    const weak = `hf_weak${'Y'.repeat(32)}`;
    hf.hub.addToken(weak, {
      user: 'sinhvien',
      role: 'fineGrained',
      scoped: [{ org: 'lab-robot', permissions: ['repo.content.read', 'repo.write'] }],
    });
    await page.goto('/train');
    await signIn(page, 'lab-robot', weak);
    const err = page.getByTestId('hub-error');
    await expect(err).toContainText('Token chưa có quyền tạo job train');
    await expect(err).toContainText('Quyền còn thiếu: tạo job (Jobs)');
    await expect(page.getByLabel('Token fine-grained')).toHaveValue('');
    expect(await browserState(page)).not.toContain(weak);
  });
});

for (const width of [1280, 1024, 390] as const) {
  for (const scheme of ['light', 'dark'] as const) {
    test(`train TUI.1 ${width}px ${scheme === 'light' ? 'sáng' : 'tối'}`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await page.emulateMedia({ colorScheme: scheme });
      const hf = await installFakeHf(page);
      await page.goto('/train');
      await expectNoSeriousA11y(page);
      await expectNoOverflow(page);
      await signIn(page);
      await fillForm(page);
      await page.getByRole('button', { name: 'Tạo job train' }).click();
      // Chờ job được tạo ở Hub giả rồi mới đọc (đọc ngay sau click có lúc chưa có job).
      await expect(page.getByTestId('train-stage')).toBeVisible();
      const job = lastJob(hf);
      hf.jobs.setStage(job.id, 'RUNNING');
      hf.jobs.appendLog(job.id, 'step:100 smpl:800 ep:3 epch:0.5 loss:1.250 grdn:3.1');
      await expect(page.getByTestId('train-last-loss')).toHaveText('1,250', { timeout: 15_000 });
      await expectNoSeriousA11y(page);
      await expectNoOverflow(page);
      await page.getByRole('button', { name: 'Huỷ job' }).click();
      await expectNoSeriousA11y(page);
      await shot(page, `train-${width}-${scheme}`);
    });
  }
}

test.describe('danh sách job: đang tải, rỗng, đọc lỗi', () => {
  test.use({ viewport: { width: 1024, height: 900 } });

  test('đang tải rồi rỗng: báo đang tải, xong thì hiện trạng thái chưa có lượt train', async ({
    page,
  }) => {
    const errors = watchConsole(page);
    await installFakeHf(page);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    await page.route('https://huggingface.co/api/jobs/lab-robot', async (route) => {
      if (route.request().method() === 'GET') await gate;
      await route.fallback();
    });
    await page.goto('/train');
    await signIn(page);
    const box = page.getByTestId('train-jobs-state');
    await expect(box).toHaveAttribute('data-state', 'loading');
    await expect(box).toHaveAttribute('aria-busy', 'true');
    await expect(box).toContainText('Đang tải danh sách job từ Hugging Face…');
    await expectNoSeriousA11y(page);
    release();
    await expect(box).toHaveAttribute('data-state', 'empty');
    await expect(box.getByRole('heading', { level: 3 })).toHaveText('Chưa có lượt train');
    await expectNoSeriousA11y(page);
    await expectNoOverflow(page);
    expect(errors).toEqual([]);
  });

  test('đọc lỗi: báo lỗi có mã, tải lại bằng bàn phím thì hết lỗi', async ({ page }) => {
    const hf = await installFakeHf(page);
    hf.inject = (method, path) =>
      method === 'GET' && path === '/api/jobs/lab-robot'
        ? { status: 500, body: '{"error":"lỗi máy chủ"}' }
        : null;
    await page.goto('/train');
    await signIn(page);
    const box = page.getByTestId('train-jobs-state');
    await expect(box).toHaveAttribute('data-state', 'failed');
    await expect(box).toContainText('Chưa đọc được danh sách job');
    await expect(page.getByTestId('train-error')).toBeVisible();
    await expectNoSeriousA11y(page);
    hf.inject = null;
    await box.getByRole('button', { name: 'Tải lại danh sách job' }).focus();
    await page.keyboard.press('Enter');
    await expect(box).toHaveAttribute('data-state', 'empty');
  });
});

test('TUI.2 đăng nhập, tạo và huỷ job bằng bàn phím', async ({ page }) => {
  const hf = await installFakeHf(page);
  await page.goto('/train');
  await page.getByLabel('Tên tổ chức trên Hugging Face').focus();
  await page.keyboard.type('lab-robot');
  await page.keyboard.press('Tab');
  await page.keyboard.type(FAKE_ORG_TOKEN);
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('hub-namespace')).toHaveText('lab-robot');
  await page.getByLabel('Dataset trên Hugging Face').focus();
  await page.keyboard.type('lab-robot/gap-khoi');
  await expect(page.getByTestId('train-cost')).toContainText('0,27 USD');
  const agree = page.getByRole('checkbox', { name: /Đồng ý chi tối đa/ });
  await agree.focus();
  await page.keyboard.press('Space');
  await expect(agree).toBeChecked();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('button', { name: 'Tạo job train' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('train-stage')).toHaveText('Đang chờ máy');
  const cancel = page.getByRole('button', { name: 'Huỷ job' });
  await cancel.focus();
  await page.keyboard.press('Enter');
  await expect(
    page.getByRole('alertdialog').getByRole('button', { name: 'Huỷ job' }),
  ).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('train-stage')).toHaveText('Đã huỷ');
  expect(lastJob(hf).stage).toBe('CANCELED');
});
