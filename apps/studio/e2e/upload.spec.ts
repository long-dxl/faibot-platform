// SPDX-License-Identifier: Apache-2.0
// WP-U02: màn Dataset tải dataset lên Hugging Face bằng `HubClient` thật (C10) trên Hub giả, không gọi mạng thật.
// Dataset do Platform ghi trên robot ảo và camera giả (bản 2 của PLAN), đăng nhập bằng token tổ chức ở màn Train.
// Kiểm: chưa đăng nhập thì nút khoá kèm lý do; tải lên đúng từng byte so với OPFS, không có `.faibotic/`; lỗi
// Hub thì nói lý do và bấm lại được; TUI.1 (axe) trên khung tải lên.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { exportOpfs, finalize, openAndTeleop, record, save, setup } from './d1-flow.ts';
import { FAKE_ORG_TOKEN, installFakeHf } from './fake-hf.ts';
import { installFakeStorage } from './hf-storage.ts';
import { expectNoSeriousA11y, goScreen, shot, watchConsole } from './helpers.ts';

const REPO = 'lab-robot/u02-twin';

async function signIn(page: Page): Promise<void> {
  await goScreen(page, 'Train');
  await page.getByLabel('Tên tổ chức trên Hugging Face').fill('lab-robot');
  await page.getByLabel('Token fine-grained').fill(FAKE_ORG_TOKEN);
  await page.getByRole('button', { name: 'Dùng token' }).click();
  await expect(page.getByRole('button', { name: 'Đăng xuất' })).toBeVisible();
}

test.describe('tải dataset lên Hugging Face (Hub giả)', () => {
  test.use({ viewport: { width: 1280, height: 900 } });
  test.setTimeout(240_000);

  test('chưa đăng nhập thì khoá; đăng nhập rồi tải lên đúng từng byte; lỗi Hub thì bấm lại được', async ({
    page,
  }, info) => {
    const errors = watchConsole(page);
    const hf = await installFakeHf(page);
    const puts = await installFakeStorage(page, hf);
    await setup(page);
    await openAndTeleop(page, REPO);
    await record(page, 'Gắp khối đỏ');
    await save(page, 1);
    await finalize(page);

    // File lạ trong thư mục dataset (người dùng chép vào, Finder tạo): không bao giờ lên Hub.
    const JUNK = ['notes.txt', '.DS_Store', 'thu-muc-la/anh.png', 'meta/ghi-chu.md'];
    await page.evaluate(
      async ({ id, junk }) => {
        const [ns, name] = id.split('/') as [string, string];
        let root = await navigator.storage.getDirectory();
        for (const p of ['datasets', ns, name]) root = await root.getDirectoryHandle(p);
        for (const path of junk) {
          const parts = path.split('/');
          const file = parts.pop() as string;
          let dir = root;
          for (const p of parts) dir = await dir.getDirectoryHandle(p, { create: true });
          const w = await (await dir.getFileHandle(file, { create: true })).createWritable();
          await w.write(`file lạ ${path}`);
          await w.close();
        }
      },
      { id: REPO, junk: JUNK },
    );

    await goScreen(page, 'Dataset');
    const panel = page.getByTestId('upload-panel');
    await expect(panel.getByTestId('upload-need-login')).toBeVisible();
    await expect(panel.getByRole('button', { name: 'Tải lên Hugging Face' })).toBeDisabled();

    await signIn(page);
    await goScreen(page, 'Dataset');
    await expect(panel.getByTestId('upload-account')).toContainText('lab-robot');
    await expectNoSeriousA11y(page);

    // Lỗi Hub lần đầu (tạo repo bị từ chối): báo trong khung, banner nói lý do, dữ liệu trên máy còn nguyên.
    hf.inject = (method, path) =>
      method === 'POST' && path === '/api/repos/create'
        ? { status: 403, body: JSON.stringify({ error: 'forbidden' }) }
        : null;
    await panel.getByRole('button', { name: 'Tải lên Hugging Face' }).click();
    await expect(panel.getByTestId('upload-failed')).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('[data-code^="hub."]').first()).toBeVisible();
    await expectNoSeriousA11y(page);
    await shot(page, 'dataset-tai-len-loi');
    // Sau khi tải lên, Platform đọc lại chế độ repo (`GET /api/datasets/<repo>`); Hub giả chưa có đường này nên
    // tiêm câu trả lời theo đúng trạng thái repo Hub giả đã tạo.
    const infoPath = `/api/datasets/${REPO}`;
    hf.inject = (method, path) =>
      method === 'GET' && path === infoPath
        ? { status: 200, body: JSON.stringify({ id: REPO, private: true }) }
        : null;

    await panel.getByRole('button', { name: 'Thử tải lại' }).click();
    await expect(panel.getByTestId('upload-status')).toContainText(`Đã tải lên ${REPO}`, {
      timeout: 30_000,
    });
    await expect(panel.getByTestId('upload-visibility')).toHaveAttribute(
      'data-visibility',
      'private',
    );
    await expect(panel.getByTestId('upload-visibility')).toContainText('riêng tư');
    expect(hf.urls.some((u) => new URL(u).pathname === infoPath)).toBe(true);
    await shot(page, 'dataset-tai-len-xong');

    const out = info.outputPath('dataset');
    const all = await exportOpfs(page, REPO, out);
    const local = all.filter((f) => !f.startsWith('.faibotic/') && !JUNK.includes(f));
    expect(local).toContain('meta/info.json');
    for (const f of local)
      expect(hf.hub.file('dataset', REPO, f), f).toEqual(
        new Uint8Array(readFileSync(join(out, f))),
      );
    for (const f of all.filter((x) => x.startsWith('.faibotic/')))
      expect(hf.hub.file('dataset', REPO, f), f).toBeUndefined();
    // File lạ vẫn nằm trên máy nhưng không lên Hub (danh sách cho phép `isV3Path` của lerobot-compat).
    expect(all).toEqual(expect.arrayContaining(JUNK));
    for (const f of JUNK) expect(hf.hub.file('dataset', REPO, f), f).toBeUndefined();
    // Video lớn hơn ngưỡng LFS của Hub giả: đi qua kho LFS, không nhét vào commit.
    expect(puts.length).toBeGreaterThan(0);
    expect(hf.urls.every((u) => !u.includes(FAKE_ORG_TOKEN))).toBe(true);
    expect(errors.filter((e) => !e.includes('403'))).toEqual([]);
  });
});
